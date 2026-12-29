import {
  BOT_EMPTY_MEMORY_REVISION,
  BOT_LIMITS,
  BOT_PLAN_SCHEMA_VERSION,
  type BotDailyQuotaUsage,
  type BotExecutionOutcome,
  type BotId,
  type BotLimits,
  type BotMemory,
  type BotMemorySaveInput,
  type BotPendingAction,
  type BotPlan,
  type BotPlanConfirmInput,
  type BotPlanItem,
  type BotProfile,
  type BotReasonCode,
  type BotResult,
  type BotResultItem,
  type BotRun,
  type BotRunAcceptInput,
  type BotRunCursor,
  type BotRunId,
  type BotRunPage,
  type BotRunReconcileInput,
  type BotRunStartInput,
  type BotRunStatus,
  type BotRunSummary,
  type BotSaveInput,
  type BotStep,
  type BotStepStatus,
  type BotStopItem,
  type BotStopOutcome,
  type BotStopReport,
  type BotSummary,
  type BotTarget,
  type BotUsageCompleteness,
  type BotUsageSummary,
  type DiffStats,
  type GitBranchList,
  type PendingApproval,
  type PendingQuestion,
  type ProviderId,
  type StopReason,
  type Task,
  type TaskEvent,
  type TaskEventEnvelope,
  type TaskId,
  type TokenUsage,
  type TurnId,
  type Workspace,
  type WorkspaceId,
} from "@braid/protocol-ts";
import { ulid } from "ulid";
import type { BraidApi, BraidError } from "../types";
import type { TaskDiffStore } from "./seed";

/** Default delay (ms) before `[mock:async-*]` Bot transitions auto-settle. */
export const DEFAULT_BOT_ASYNC_TRANSITION_DELAY_MS = 300;

/** Options for configuring the in-memory Bot mock engine (primarily in tests). */
export interface MockBotsOptions {
  /** Deterministic clock returning epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  /** Whether to pre-seed the canonical "交接检查员" Bot and sample runs. Defaults to `true`. */
  seedDefault?: boolean;
  /**
   * Delay in milliseconds before `[mock:async-*]` transitions auto-fire.
   * Defaults to `300`. Pass `null` (or `Infinity`) to disable timers so tests
   * drive transitions strictly via `advanceAsyncTransitions()`.
   */
  asyncTransitionDelayMs?: number | null;
  /**
   * Whether `[mock:async-*]` transitions emit `taskEvent` / `taskUpdated` notifications.
   * Defaults to `true`. Pass `false` (or include `[mock:silent-async]` in the goal) to test
   * pure polling fallback without task push events.
   */
  emitAsyncTaskEvents?: boolean;
}

/** Provider readiness & host resolution supplied by the enclosing mock API. */
export interface MockResolvedProvider {
  exists: boolean;
  ready: boolean;
  enabled: boolean;
  hostId: string | null;
}

/** Host state bridge connecting the Bot mock module with existing mock Tasks, Approvals, and Workspaces. */
export interface MockBotsHostContext {
  workspaces: Map<WorkspaceId, Workspace>;
  workspaceBranches: Map<WorkspaceId, GitBranchList>;
  tasks: Map<TaskId, Task>;
  eventsByTask: Map<TaskId, TaskEventEnvelope[]>;
  diffsByTask: Map<TaskId, TaskDiffStore>;
  pendingApprovals: Map<string, PendingApproval>;
  pendingQuestions: Map<string, PendingQuestion>;
  resolveProvider: (providerId: ProviderId) => MockResolvedProvider;
  emitTaskEvent: (
    task: Task,
    turnId: TurnId | null,
    event: TaskEvent,
  ) => TaskEventEnvelope;
  emitTaskUpdated: (task: Task) => void;
  clearPendingForTask: (taskId: TaskId) => void;
  options?: MockBotsOptions;
}

/** The 13 Bot commands on {@link BraidApi}. */
export type BotApiMethods = Pick<
  BraidApi,
  | "botList"
  | "botGet"
  | "botSave"
  | "botMemoryGet"
  | "botMemorySave"
  | "botRunStart"
  | "botRunList"
  | "botRunGet"
  | "botPlanConfirm"
  | "botRunCancel"
  | "botStopAll"
  | "botRunAccept"
  | "botRunReconcile"
>;

/** In-memory Bot mock controller with lifecycle hooks, async transition control, and deterministic reset. */
export interface MockBotsModule {
  api: BotApiMethods;
  reset: () => void;
  /** Deterministically executes queued `[mock:async-*]` transitions (optionally scoped to one Run) and returns the count executed. */
  advanceAsyncTransitions: (runId?: BotRunId) => number;
  /** Returns the number of currently queued `[mock:async-*]` transitions. */
  pendingAsyncTransitionCount: () => number;
  getManagedTurnId: (taskId: TaskId) => TurnId | null;
  onApprovalResolved: (
    taskId: TaskId,
    requestId: string,
    optionId: string,
  ) => void;
  onQuestionResolved: (
    taskId: TaskId,
    requestId: string,
    dismissed: boolean,
  ) => void;
  onTaskDeleted: (taskId: TaskId) => void;
  onWorkspaceRemoved: (workspaceId: WorkspaceId) => void;
}

const MS_PER_DAY = 86_400_000;
const DEFAULT_BASE_COMMIT = "6d4c219a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e";
const SEED_BASE_TS = 1_796_364_000_000;
const SEED_BOT_ID = "01JBOT00000000000000000001";

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
];

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const UTF8_ENCODER = new TextEncoder();

/** Returns exact UTF-8 byte length of a string (matching Rust `str::len`). */
export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

/** Synchronous FIPS 180-4 SHA-256 hex digest over UTF-8 bytes (matches Rust `sha2::Sha256`). */
export function sha256Hex(text: string): string {
  const bytes = UTF8_ENCODER.encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

function makeBotError(
  code: "not_found" | "conflict" | "provider_unavailable" | "invalid_path",
  reason: BotReasonCode,
  message: string,
): BraidError {
  return { code, message: `[${reason}] ${message}` };
}

function containsSecretPattern(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

function utcDayFromMs(ms: number): string {
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function nextUtcMidnightMs(ms: number): number {
  const dayIndex = Math.floor(ms / MS_PER_DAY);
  return (dayIndex + 1) * MS_PER_DAY;
}

function runOccupiesSlot(status: BotRunStatus): boolean {
  return (
    status === "planning" ||
    status === "awaitingPlan" ||
    status === "executing" ||
    status === "cancelling" ||
    status === "reconciling"
  );
}

function stepIsActive(status: BotStepStatus): boolean {
  return (
    status === "reserved" ||
    status === "preparing" ||
    status === "running" ||
    status === "waitingApproval" ||
    status === "waitingQuestion" ||
    status === "cancelling" ||
    status === "reconciling"
  );
}

function truncateGoalPreview(goal: string): string {
  const singleLine = goal.trim().replace(/\s+/g, " ");
  if (singleLine.length <= 80) return singleLine;
  return `${singleLine.slice(0, 77)}...`;
}

function zeroDiffStats(): DiffStats {
  return { files: 0, additions: 0, deletions: 0 };
}

function sumDiffStats(steps: readonly BotStep[]): DiffStats {
  let files = 0;
  let additions = 0;
  let deletions = 0;
  for (const step of steps) {
    if (!step.diffStats) continue;
    files += step.diffStats.files;
    additions += step.diffStats.additions;
    deletions += step.diffStats.deletions;
  }
  return { files, additions, deletions };
}

function computeUsageSummary(steps: readonly BotStep[]): BotUsageSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let measuredSteps = 0;
  let unmeasuredSteps = 0;

  for (const step of steps) {
    const executed =
      step.status === "completed" ||
      step.status === "incomplete" ||
      step.status === "failed" ||
      step.status === "interrupted" ||
      (step.status === "cancelled" && step.startedAt != null);
    if (!executed) continue;
    if (step.usageKnown && step.usage) {
      inputTokens += step.usage.input;
      outputTokens += step.usage.output;
      measuredSteps += 1;
    } else {
      unmeasuredSteps += 1;
    }
  }

  let completeness: BotUsageCompleteness = "unknown";
  if (measuredSteps > 0 && unmeasuredSteps === 0) {
    completeness = "complete";
  } else if (measuredSteps > 0 && unmeasuredSteps > 0) {
    completeness = "partial";
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    completeness,
    measuredSteps,
    unmeasuredSteps,
  };
}

function buildResultFromSteps(
  outcome: BotExecutionOutcome,
  headline: string,
  steps: readonly BotStep[],
  nowMs: number,
  verificationNote?: string,
): BotResult {
  const reportSteps =
    steps.length > 1 ? steps.filter((s) => s.kind === "worker") : [...steps];
  const items: BotResultItem[] = reportSteps.map((step) => ({
    stepId: step.id,
    kind: step.kind,
    ordinal: step.ordinal,
    title: step.title,
    target: structuredClone(step.target),
    status: step.status,
    ...(step.stopReason ? { stopReason: step.stopReason } : {}),
    ...(step.reasonCode ? { reasonCode: step.reasonCode } : {}),
    ...(step.taskId ? { taskId: step.taskId } : {}),
    taskMissing: step.taskMissing,
    ...(step.worktreePath ? { worktreePath: step.worktreePath } : {}),
    ...(step.diffStats ? { diffStats: structuredClone(step.diffStats) } : {}),
    ...(step.usage ? { usage: structuredClone(step.usage) } : {}),
    usageKnown: step.usageKnown,
    ...(step.summary ? { summary: step.summary } : {}),
    ...(step.error ? { error: step.error } : {}),
    verificationStatus: "unverified",
    verificationNote: "未执行验收脚本",
  }));
  return {
    outcome,
    headline,
    items,
    usage: computeUsageSummary(steps),
    verificationStatus: "unverified",
    hasVerificationEvidence: false,
    ...(verificationNote ? { verificationNote } : {}),
    diffStats: sumDiffStats(reportSteps),
    generatedAt: nowMs,
  };
}

function compareRunsDesc(a: BotRun, b: BotRun): number {
  if (a.createdAt !== b.createdAt) {
    return b.createdAt - a.createdAt;
  }
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

function normalizeLimits(raw: BotLimits | undefined): BotLimits {
  return {
    maxWorkers: raw?.maxWorkers ?? BOT_LIMITS.defaultMaxWorkers,
    maxParallel: raw?.maxParallel ?? BOT_LIMITS.defaultMaxParallel,
    timeoutMinutes: raw?.timeoutMinutes ?? BOT_LIMITS.defaultTimeoutMinutes,
    dailySteps: raw?.dailySteps ?? BOT_LIMITS.defaultDailySteps,
    ...(raw?.dailyTokens != null ? { dailyTokens: raw.dailyTokens } : {}),
  };
}

function validateLimits(limits: BotLimits): void {
  if (
    !Number.isInteger(limits.maxWorkers) ||
    limits.maxWorkers < 1 ||
    limits.maxWorkers > BOT_LIMITS.maxWorkersLimit
  ) {
    throw makeBotError(
      "conflict",
      "validationFailed",
      `maxWorkers 必须在 1..=${BOT_LIMITS.maxWorkersLimit} 之间`,
    );
  }
  if (
    !Number.isInteger(limits.maxParallel) ||
    limits.maxParallel < 1 ||
    limits.maxParallel > BOT_LIMITS.maxParallelLimit ||
    limits.maxParallel > limits.maxWorkers
  ) {
    throw makeBotError(
      "conflict",
      "validationFailed",
      `maxParallel 必须在 1..=${limits.maxWorkers} 之间且不超过 ${BOT_LIMITS.maxParallelLimit}`,
    );
  }
  if (
    !Number.isInteger(limits.timeoutMinutes) ||
    limits.timeoutMinutes < BOT_LIMITS.minTimeoutMinutes ||
    limits.timeoutMinutes > BOT_LIMITS.maxTimeoutMinutes
  ) {
    throw makeBotError(
      "conflict",
      "validationFailed",
      `timeoutMinutes 必须在 ${BOT_LIMITS.minTimeoutMinutes}..=${BOT_LIMITS.maxTimeoutMinutes} 之间`,
    );
  }
  if (
    !Number.isInteger(limits.dailySteps) ||
    limits.dailySteps < BOT_LIMITS.minDailySteps ||
    limits.dailySteps > BOT_LIMITS.maxDailySteps
  ) {
    throw makeBotError(
      "conflict",
      "validationFailed",
      `dailySteps 必须在 ${BOT_LIMITS.minDailySteps}..=${BOT_LIMITS.maxDailySteps} 之间`,
    );
  }
  if (
    limits.dailyTokens != null &&
    (!Number.isInteger(limits.dailyTokens) ||
      limits.dailyTokens < BOT_LIMITS.minDailyTokens)
  ) {
    throw makeBotError(
      "conflict",
      "validationFailed",
      `dailyTokens 必须为正整数（>= ${BOT_LIMITS.minDailyTokens}）或留空`,
    );
  }
}

function normalizeTarget(raw: BotTarget): BotTarget {
  const key = raw.key.trim();
  if (key.length === 0) {
    throw makeBotError("conflict", "validationFailed", "目标 key 不能为空");
  }
  if (utf8ByteLength(key) > BOT_LIMITS.maxTargetKeyBytes) {
    throw makeBotError(
      "conflict",
      "byteLimitExceeded",
      `目标 key 超出 ${BOT_LIMITS.maxTargetKeyBytes} 字节上限`,
    );
  }
  const provider = raw.provider.trim();
  if (provider.length === 0) {
    throw makeBotError(
      "conflict",
      "validationFailed",
      "目标 provider 不能为空",
    );
  }
  const label = raw.label?.trim() || undefined;
  const model = raw.model?.trim() || undefined;
  return {
    key,
    ...(label ? { label } : {}),
    provider,
    ...(model ? { model } : {}),
    ...(raw.effort ? { effort: raw.effort } : {}),
  };
}

function canonicalConfirmDigest(items: BotPlanConfirmInput["items"]): string {
  const normalized = items.map((item) => ({
    id: item.id,
    title: item.title.trim(),
    targetKey: item.targetKey.trim(),
    prompt: item.prompt.trim(),
  }));
  return sha256Hex(JSON.stringify(normalized));
}

function canonicalStartFingerprint(input: BotRunStartInput): string {
  return sha256Hex(
    JSON.stringify({
      mode: input.mode,
      goal: input.goal.trim(),
      expectedProfileRevision: input.expectedProfileRevision,
      expectedMemoryRevision: input.expectedMemoryRevision,
    }),
  );
}

interface StoredBotMemory {
  markdown: string;
  revision: string;
  byteLen: number;
  updatedAt: number | null;
}

interface StoredRunRecord {
  run: BotRun;
  requestFingerprint: string;
}

interface PendingAsyncTransition {
  runId: BotRunId;
  stage: "planning" | "executing";
  timer: ReturnType<typeof setTimeout> | null;
  execute: () => void;
}

function resolveAsyncTransitionDelayMs(
  option: number | null | undefined,
): number | null {
  if (option === null) return null;
  if (option === undefined) return DEFAULT_BOT_ASYNC_TRANSITION_DELAY_MS;
  if (!Number.isFinite(option)) return null;
  return Math.max(0, Math.floor(option));
}

/** Creates an isolated, resettable in-memory Bot mock engine integrated with {@link MockBotsHostContext}. */
export function createMockBotsModule(ctx: MockBotsHostContext): MockBotsModule {
  const now = ctx.options?.now ?? (() => Date.now());
  const seedDefault = ctx.options?.seedDefault ?? true;
  const asyncTransitionDelayMs = resolveAsyncTransitionDelayMs(
    ctx.options?.asyncTransitionDelayMs,
  );
  const emitAsyncTaskEventsDefault = ctx.options?.emitAsyncTaskEvents ?? true;

  const bots = new Map<BotId, BotProfile>();
  const memories = new Map<BotId, StoredBotMemory>();
  const runs = new Map<BotRunId, StoredRunRecord>();
  const runIdByRequestKey = new Map<string, BotRunId>();
  const stepRefByTaskId = new Map<
    TaskId,
    { runId: BotRunId; stepId: string }
  >();
  const managedTaskIds = new Set<TaskId>();
  const pendingAsyncTransitions = new Map<BotRunId, PendingAsyncTransition>();

  function shouldEmitAsyncEvents(goal: string): boolean {
    if (!emitAsyncTaskEventsDefault) return false;
    return !goal.includes("[mock:silent-async]");
  }

  function cancelAsyncTransition(runId: BotRunId): void {
    const pending = pendingAsyncTransitions.get(runId);
    if (!pending) return;
    if (pending.timer !== null) {
      globalThis.clearTimeout(pending.timer);
    }
    pendingAsyncTransitions.delete(runId);
  }

  function clearAllAsyncTransitions(): void {
    for (const pending of pendingAsyncTransitions.values()) {
      if (pending.timer !== null) {
        globalThis.clearTimeout(pending.timer);
      }
    }
    pendingAsyncTransitions.clear();
  }

  function scheduleAsyncTransition(
    runId: BotRunId,
    stage: "planning" | "executing",
    execute: () => void,
  ): void {
    cancelAsyncTransition(runId);
    const entry: PendingAsyncTransition = {
      runId,
      stage,
      timer: null,
      execute,
    };
    pendingAsyncTransitions.set(runId, entry);
    if (asyncTransitionDelayMs !== null) {
      entry.timer = globalThis.setTimeout(() => {
        const current = pendingAsyncTransitions.get(runId);
        if (current !== entry) return;
        pendingAsyncTransitions.delete(runId);
        entry.timer = null;
        entry.execute();
      }, asyncTransitionDelayMs);
    }
  }

  function advanceAsyncTransitions(runId?: BotRunId): number {
    const targets: PendingAsyncTransition[] = [];
    if (runId !== undefined) {
      const single = pendingAsyncTransitions.get(runId);
      if (single) targets.push(single);
    } else {
      targets.push(...pendingAsyncTransitions.values());
    }
    let count = 0;
    for (const entry of targets) {
      const current = pendingAsyncTransitions.get(entry.runId);
      if (current !== entry) continue;
      if (entry.timer !== null) {
        globalThis.clearTimeout(entry.timer);
        entry.timer = null;
      }
      pendingAsyncTransitions.delete(entry.runId);
      entry.execute();
      count += 1;
    }
    return count;
  }

  function pendingAsyncTransitionCount(): number {
    return pendingAsyncTransitions.size;
  }

  function getMemoryRecord(botId: BotId): StoredBotMemory {
    return (
      memories.get(botId) ?? {
        markdown: "",
        revision: BOT_EMPTY_MEMORY_REVISION,
        byteLen: 0,
        updatedAt: null,
      }
    );
  }

  function requireBot(botId: BotId): BotProfile {
    const bot = bots.get(botId);
    if (!bot) {
      throw makeBotError(
        "not_found",
        "validationFailed",
        `Bot '${botId}' 不存在`,
      );
    }
    return bot;
  }

  function requireRun(runId: BotRunId): StoredRunRecord {
    const rec = runs.get(runId);
    if (!rec) {
      throw makeBotError(
        "not_found",
        "validationFailed",
        `Bot Run '${runId}' 不存在`,
      );
    }
    return rec;
  }

  function getRunsForBot(botId: BotId): BotRun[] {
    const list: BotRun[] = [];
    for (const rec of runs.values()) {
      if (rec.run.botId === botId) {
        list.push(rec.run);
      }
    }
    list.sort(compareRunsDesc);
    return list;
  }

  function findActiveRunForBot(botId: BotId): BotRun | null {
    for (const rec of runs.values()) {
      if (rec.run.botId === botId && runOccupiesSlot(rec.run.status)) {
        return rec.run;
      }
    }
    return null;
  }

  function computeDailyQuotaUsage(
    bot: BotProfile,
    nowMs: number,
  ): BotDailyQuotaUsage {
    const utcDay = utcDayFromMs(nowMs);
    let stepsUsed = 0;
    let tokensUsed = 0;
    let measured = 0;
    let unmeasured = 0;

    for (const rec of runs.values()) {
      if (rec.run.botId !== bot.id) continue;
      for (const step of rec.run.steps) {
        if (step.billingDay !== utcDay) continue;
        // Unstarted cancelled/blocked steps release their reservation.
        const counted =
          step.startedAt != null ||
          step.status === "reserved" ||
          step.status === "preparing" ||
          step.status === "running" ||
          step.status === "waitingApproval" ||
          step.status === "waitingQuestion" ||
          step.status === "cancelling" ||
          step.status === "reconciling";
        if (!counted) continue;
        stepsUsed += 1;
        const finishedOrStarted =
          step.status === "completed" ||
          step.status === "incomplete" ||
          step.status === "failed" ||
          step.status === "interrupted" ||
          (step.status === "cancelled" && step.startedAt != null);
        if (finishedOrStarted) {
          if (step.usageKnown && step.usage) {
            tokensUsed += step.usage.input + step.usage.output;
            measured += 1;
          } else {
            unmeasured += 1;
          }
        }
      }
    }

    let tokenCompleteness: BotUsageCompleteness = "complete";
    if (measured === 0 && unmeasured === 0) {
      tokenCompleteness = "complete";
    } else if (measured > 0 && unmeasured === 0) {
      tokenCompleteness = "complete";
    } else if (measured > 0 && unmeasured > 0) {
      tokenCompleteness = "partial";
    } else {
      tokenCompleteness = "unknown";
    }

    return {
      utcDay,
      resetsAt: nextUtcMidnightMs(nowMs),
      stepsUsed,
      stepsLimit: bot.limits.dailySteps,
      tokensUsed,
      ...(bot.limits.dailyTokens != null
        ? { tokensLimit: bot.limits.dailyTokens }
        : {}),
      tokenCompleteness,
    };
  }

  function collectPendingActionsForRun(run: BotRun): BotPendingAction[] {
    const actions: BotPendingAction[] = [];
    for (const step of run.steps) {
      if (step.status === "waitingApproval") {
        actions.push({
          kind: "approval",
          botId: run.botId,
          runId: run.id,
          stepId: step.id,
          ...(step.taskId ? { taskId: step.taskId } : {}),
          ...(step.turnId ? { turnId: step.turnId } : {}),
          ...(step.waitingRequestId
            ? { requestId: step.waitingRequestId }
            : {}),
          createdAt: step.startedAt ?? run.updatedAt,
        });
      } else if (step.status === "waitingQuestion") {
        actions.push({
          kind: "question",
          botId: run.botId,
          runId: run.id,
          stepId: step.id,
          ...(step.taskId ? { taskId: step.taskId } : {}),
          ...(step.turnId ? { turnId: step.turnId } : {}),
          ...(step.waitingRequestId
            ? { requestId: step.waitingRequestId }
            : {}),
          createdAt: step.startedAt ?? run.updatedAt,
        });
      } else if (step.status === "reconciling") {
        actions.push({
          kind: "reconcile",
          botId: run.botId,
          runId: run.id,
          stepId: step.id,
          ...(step.taskId ? { taskId: step.taskId } : {}),
          ...(step.turnId ? { turnId: step.turnId } : {}),
          createdAt: run.updatedAt,
        });
      }
    }

    if (run.status === "awaitingPlan") {
      actions.push({
        kind: "planConfirm",
        botId: run.botId,
        runId: run.id,
        createdAt: run.updatedAt,
      });
    } else if (run.status === "reconciling" && actions.length === 0) {
      actions.push({
        kind: "reconcile",
        botId: run.botId,
        runId: run.id,
        createdAt: run.updatedAt,
      });
    } else if (run.status === "review" && run.acceptedAt == null) {
      actions.push({
        kind: "reviewAccept",
        botId: run.botId,
        runId: run.id,
        createdAt: run.updatedAt,
      });
    }
    return actions;
  }

  function buildRunSummary(run: BotRun): BotRunSummary {
    const actions = collectPendingActionsForRun(run);
    const taskIds = run.steps
      .map((s) => s.taskId)
      .filter((id): id is TaskId => Boolean(id));
    const activeTaskIds = run.steps
      .filter((s) => stepIsActive(s.status) && Boolean(s.taskId))
      .map((s) => s.taskId as TaskId);
    const completedStepCount = run.steps.filter(
      (s) => s.status === "completed",
    ).length;

    return {
      id: run.id,
      botId: run.botId,
      requestId: run.requestId,
      revision: run.revision,
      mode: run.mode,
      goalPreview: truncateGoalPreview(run.goal),
      status: run.status,
      ...(run.result ? { outcome: run.result.outcome } : {}),
      ...(run.reasonCode ? { reasonCode: run.reasonCode } : {}),
      stepCount: run.steps.length,
      completedStepCount,
      pendingCount: actions.length,
      ...(actions[0] ? { pendingKind: actions[0].kind } : {}),
      taskIds,
      activeTaskIds,
      verificationStatus: run.result?.verificationStatus ?? "unverified",
      ...(run.acceptedAt != null ? { acceptedAt: run.acceptedAt } : {}),
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    };
  }

  function buildBotSummary(bot: BotProfile, nowMs: number): BotSummary {
    const botRuns = getRunsForBot(bot.id);
    const activeRun = botRuns.find((r) => runOccupiesSlot(r.status)) ?? null;
    const currentRun = activeRun ?? botRuns[0] ?? null;

    const pendingActions: BotPendingAction[] = [];
    for (const run of botRuns) {
      if (runOccupiesSlot(run.status) || run.status === "review") {
        pendingActions.push(...collectPendingActionsForRun(run));
      }
    }

    const activeTaskIds = activeRun
      ? activeRun.steps
          .filter((s) => stepIsActive(s.status) && Boolean(s.taskId))
          .map((s) => s.taskId as TaskId)
      : [];

    const memory = getMemoryRecord(bot.id);
    return {
      id: bot.id,
      revision: bot.revision,
      name: bot.name,
      avatar: bot.avatar,
      purpose: bot.purpose,
      workspaceId: bot.workspaceId,
      ...(bot.workspaceName ? { workspaceName: bot.workspaceName } : {}),
      ...(bot.sshHostId ? { sshHostId: bot.sshHostId } : {}),
      workspaceMissing: bot.workspaceMissing,
      coordinatorProvider: bot.coordinator.provider,
      workerCount: bot.workers.length,
      enabled: bot.enabled,
      archived: bot.archived,
      memoryRevision: memory.revision,
      ...(currentRun ? { currentRun: buildRunSummary(currentRun) } : {}),
      ...(pendingActions[0] ? { pendingKind: pendingActions[0].kind } : {}),
      pendingCount: pendingActions.length,
      pendingActions,
      activeTaskIds,
      dailyUsage: computeDailyQuotaUsage(bot, nowMs),
      createdAt: bot.createdAt,
      updatedAt: bot.updatedAt,
    };
  }

  function validateTargetAvailability(
    target: BotTarget,
    workspaceHostId: string | null,
  ): void {
    const info = ctx.resolveProvider(target.provider);
    if (!info.exists || !info.enabled || !info.ready) {
      throw makeBotError(
        "provider_unavailable",
        "targetUnavailable",
        `目标 '${target.key}' 对应的 Agent '${target.provider}' 不可用或未就绪`,
      );
    }
    if (info.hostId !== workspaceHostId) {
      throw makeBotError(
        "conflict",
        "targetHostMismatch",
        `目标 '${target.key}' 的主机与 Bot 工作区主机不匹配`,
      );
    }
  }

  function createManagedTaskForStep(params: {
    bot: BotProfile;
    run: BotRun;
    step: BotStep;
    promptText: string;
    initialStatus: Task["status"];
    nowMs: number;
    emitEvents: boolean;
  }): { task: Task; turnId: TurnId } {
    const { bot, run, step, promptText, initialStatus, nowMs, emitEvents } =
      params;
    const ws = ctx.workspaces.get(bot.workspaceId);
    const taskId: TaskId = step.taskId ?? `task-bot-${ulid()}`;
    const turnId: TurnId = step.turnId ?? `turn-bot-${ulid()}`;
    const slug = `${run.id.slice(-6).toLowerCase()}-${step.kind === "coordinator" ? "coord" : `w${step.ordinal}`}`;
    const baseBranch = run.baseBranch ?? "main";
    const worktreePath = bot.sshHostId
      ? `/home/dev/.local/share/braid/worktrees/${ws?.name ?? "repo"}-bot/${slug}`
      : `D:\\worktrees\\${ws?.name ?? "Braid"}-bot\\${slug}`;
    const worktreeBranch = `braid/bot-${slug}`;

    const task: Task = {
      id: taskId,
      workspaceId: bot.workspaceId,
      title: step.title,
      provider: step.target.provider,
      model: step.target.model ?? null,
      mode: "default",
      effort: step.target.effort ?? null,
      approvalPolicy: "ask",
      status: initialStatus,
      unread: false,
      cwd: worktreePath,
      worktree: {
        path: worktreePath,
        branch: worktreeBranch,
        baseBranch,
        baseCommit: run.baseCommit,
      },
      providerSessionId: `bot-sess-${slug}`,
      diffStats: zeroDiffStats(),
      pinned: false,
      archived: false,
      createdAt: nowMs,
      updatedAt: nowMs,
      lastEventSeq: 0,
    };

    ctx.tasks.set(taskId, task);
    ctx.eventsByTask.set(taskId, []);
    managedTaskIds.add(taskId);
    step.taskId = taskId;
    step.turnId = turnId;
    step.worktreePath = worktreePath;
    step.worktreeBranch = worktreeBranch;
    stepRefByTaskId.set(taskId, { runId: run.id, stepId: step.id });

    const pushEvent = (tId: TurnId | null, event: TaskEvent) => {
      if (emitEvents) {
        const env = ctx.emitTaskEvent(task, tId, event);
        step.afterSeq = env.seq;
      } else {
        const seq = task.lastEventSeq + 1;
        task.lastEventSeq = seq;
        task.updatedAt = nowMs;
        const env: TaskEventEnvelope = {
          taskId,
          seq,
          ts: nowMs,
          turnId: tId,
          event,
        };
        ctx.eventsByTask.get(taskId)?.push(env);
        step.afterSeq = seq;
      }
    };

    pushEvent(null, {
      type: "sessionStarted",
      providerSessionId: task.providerSessionId ?? `bot-sess-${slug}`,
      models: [],
      modes: [],
      currentModel: task.model,
      currentMode: task.mode,
    });
    pushEvent(turnId, {
      type: "turnStarted",
      turnId,
      content: [{ text: { text: promptText } }],
    });
    if (emitEvents) {
      ctx.emitTaskUpdated(task);
    }

    return { task, turnId };
  }

  function finishManagedStepTurn(params: {
    task: Task;
    step: BotStep;
    turnId: TurnId;
    replyText: string | null;
    stopReason: StopReason;
    usage: TokenUsage | null;
    usageKnown: boolean;
    stepStatus: BotStepStatus;
    reasonCode?: BotReasonCode;
    errorText?: string;
    diff?: {
      path: string;
      unified: string;
      additions: number;
      deletions: number;
    };
    nowMs: number;
    emitEvents: boolean;
  }): void {
    const {
      task,
      step,
      turnId,
      replyText,
      stopReason,
      usage,
      usageKnown,
      stepStatus,
      reasonCode,
      errorText,
      diff,
      nowMs,
      emitEvents,
    } = params;

    const pushEvent = (tId: TurnId | null, event: TaskEvent) => {
      if (emitEvents) {
        const env = ctx.emitTaskEvent(task, tId, event);
        step.afterSeq = env.seq;
      } else {
        const seq = task.lastEventSeq + 1;
        task.lastEventSeq = seq;
        task.updatedAt = nowMs;
        const env: TaskEventEnvelope = {
          taskId: task.id,
          seq,
          ts: nowMs,
          turnId: tId,
          event,
        };
        ctx.eventsByTask.get(task.id)?.push(env);
        step.afterSeq = seq;
      }
    };

    if (replyText !== null && replyText.length > 0) {
      const itemId = `msg-${step.id}`;
      pushEvent(turnId, { type: "messageDelta", itemId, text: replyText });
      pushEvent(turnId, { type: "messageDone", itemId });
    }

    if (diff) {
      const diffSummary = {
        path: diff.path,
        change: "modified" as const,
        additions: diff.additions,
        deletions: diff.deletions,
        binary: false,
      };
      const fileDiff = {
        path: diff.path,
        oldText: "// before\n",
        newText: "// after\n",
        unified: diff.unified,
        binary: false,
      };
      ctx.diffsByTask.set(task.id, {
        summaries: [diffSummary],
        files: { [diff.path]: fileDiff },
        byTurn: {
          [turnId]: {
            summaries: [diffSummary],
            files: { [diff.path]: fileDiff },
          },
        },
      });
      const stats: DiffStats = {
        files: 1,
        additions: diff.additions,
        deletions: diff.deletions,
      };
      task.diffStats = stats;
      step.diffStats = stats;
      pushEvent(turnId, {
        type: "fileChanged",
        itemId: `fc-${step.id}`,
        path: diff.path,
        change: "modified",
        unifiedDiff: diff.unified,
      });
    }

    pushEvent(turnId, {
      type: "turnCompleted",
      turnId,
      stopReason,
      usage,
      durationMs: 1200,
    });

    task.status =
      stopReason === "cancelled"
        ? "cancelled"
        : stopReason === "error"
          ? "failed"
          : "idle";
    task.unread = true;
    task.updatedAt = nowMs;

    step.status = stepStatus;
    step.stopReason = stopReason;
    step.usage = usage;
    step.usageKnown = usageKnown;
    step.summary = replyText ?? undefined;
    step.reasonCode = reasonCode;
    step.error = errorText;
    step.waitingRequestId = undefined;
    step.finishedAt = nowMs;

    if (emitEvents) {
      ctx.emitTaskUpdated(task);
    }
  }

  function settleRunIfAllWorkersFinished(run: BotRun, nowMs: number): void {
    const workers = run.steps.filter((s) => s.kind === "worker");
    if (workers.length === 0) return;
    if (workers.some((s) => stepIsActive(s.status))) {
      return;
    }

    const completedCount = workers.filter(
      (s) => s.status === "completed",
    ).length;
    const allCancelled = workers.every((s) => s.status === "cancelled");

    if (completedCount === workers.length) {
      run.status = "review";
      run.reasonCode = undefined;
      run.error = undefined;
      run.result = buildResultFromSteps(
        "succeeded",
        `全部 ${workers.length} 项子任务执行完成（未运行验收脚本，等待审阅）`,
        run.steps,
        nowMs,
        "未执行项目验收脚本，请人工核对各子任务会话与 Diff 后决定是否验收。",
      );
    } else if (allCancelled) {
      run.status = "cancelled";
      run.reasonCode = run.reasonCode ?? "userCancelled";
      run.result = buildResultFromSteps(
        "cancelled",
        "委托已取消",
        run.steps,
        nowMs,
      );
    } else if (completedCount > 0) {
      const firstIssue = workers.find((s) => s.status !== "completed");
      run.status = "partial";
      run.reasonCode = firstIssue?.reasonCode;
      run.error = firstIssue?.error;
      run.result = buildResultFromSteps(
        "partial",
        `部分完成：${completedCount} 项完成，${workers.length - completedCount} 项未完成或被阻止`,
        run.steps,
        nowMs,
        "部分子任务未完成，未执行验收脚本。",
      );
    } else {
      const firstIssue = workers[0];
      run.status = "failed";
      run.reasonCode = firstIssue?.reasonCode ?? "turnError";
      run.error = firstIssue?.error ?? "全部子任务均未取得可用结果";
      run.result = buildResultFromSteps(
        "failed",
        "执行失败：未取得可用结果",
        run.steps,
        nowMs,
      );
    }
    run.revision += 1;
    run.updatedAt = nowMs;
  }

  function settleReconcilingRun(params: {
    run: BotRun;
    nowMs: number;
    manualConfirm: boolean;
  }): void {
    const { run, nowMs, manualConfirm } = params;
    const fallbackReason: BotReasonCode =
      run.reasonCode === "interruptedOnRestart" ||
      (!manualConfirm && run.reasonCode === "reconciliationPending")
        ? "interruptedOnRestart"
        : run.reasonCode === "stopUnverified"
          ? "stopUnverified"
          : "userCancelled";

    for (const step of run.steps) {
      if (!stepIsActive(step.status)) continue;
      const stepReason: BotReasonCode =
        step.reasonCode === "interruptedOnRestart" ||
        (!manualConfirm && step.reasonCode === "reconciliationPending")
          ? "interruptedOnRestart"
          : step.reasonCode === "stopUnverified"
            ? "stopUnverified"
            : fallbackReason;
      if (step.taskId) {
        ctx.clearPendingForTask(step.taskId);
        const task = ctx.tasks.get(step.taskId);
        if (
          task &&
          (task.status === "starting" ||
            task.status === "running" ||
            task.status === "awaitingApproval")
        ) {
          task.status = "cancelled";
          task.updatedAt = nowMs;
          ctx.emitTaskUpdated(task);
        }
      }
      step.status = "interrupted";
      step.reasonCode = stepReason;
      step.error = manualConfirm
        ? "已人工确认远端或子进程已停止，保留关联任务与 Worktree 供检查。"
        : "重新核实确认进程已停止且未产出完整结果，保留关联任务与 Worktree 供检查。";
      step.waitingRequestId = undefined;
      step.finishedAt = nowMs;
    }

    const workers = run.steps.filter((s) => s.kind === "worker");
    const deliverableSteps = workers.length > 0 ? workers : run.steps;
    const completedCount = deliverableSteps.filter(
      (s) => s.status === "completed",
    ).length;

    if (
      deliverableSteps.length > 0 &&
      completedCount === deliverableSteps.length
    ) {
      run.status = "review";
      run.reasonCode = undefined;
      run.error = undefined;
      run.result = buildResultFromSteps(
        "succeeded",
        `核实完成：全部 ${completedCount} 项已完成（未运行验收脚本，等待审阅）`,
        run.steps,
        nowMs,
        "已释放执行槽，未执行项目验收脚本，请人工核对后决定是否验收。",
      );
    } else if (completedCount > 0) {
      run.status = "partial";
      run.reasonCode = fallbackReason;
      run.error = manualConfirm
        ? "已人工确认停止并释放执行槽：保留已完成子任务与证据，其余待核实步骤记为已中断。"
        : "重新核实已结算并释放执行槽：保留已完成子任务与证据，其余步骤记为已中断。";
      run.result = buildResultFromSteps(
        "partial",
        `部分完成（${manualConfirm ? "人工确认已停止" : "核实已结算"}）：${completedCount} 项完成，${deliverableSteps.length - completedCount} 项中断`,
        run.steps,
        nowMs,
        "已释放执行槽，未执行项目验收脚本。",
      );
    } else {
      run.status = "interrupted";
      run.reasonCode = fallbackReason;
      run.error = manualConfirm
        ? "已人工确认停止并释放执行槽，未自动重发；请人工检查遗留 Worktree。"
        : "重新核实确认已停止并释放执行槽，未自动重发；请人工检查遗留 Worktree。";
      run.result = buildResultFromSteps(
        "interrupted",
        manualConfirm
          ? "已人工确认停止并释放执行槽（请检查遗留 Worktree）"
          : "核实确认已停止并释放执行槽（请检查遗留 Worktree）",
        run.steps,
        nowMs,
        "已释放执行槽，未执行项目验收脚本。",
      );
    }

    run.revision += 1;
    run.updatedAt = nowMs;
  }

  function completeAnswerCoordinatorStep(params: {
    bot: BotProfile;
    memoryRevision: string;
    run: BotRun;
    coordStep: BotStep;
    task: Task;
    turnId: TurnId;
    nowMs: number;
    emitEvents: boolean;
  }): void {
    const {
      bot,
      memoryRevision,
      run,
      coordStep,
      task,
      turnId,
      nowMs,
      emitEvents,
    } = params;
    const goal = run.goal;

    if (goal.includes("[mock:refusal]")) {
      finishManagedStepTurn({
        task,
        step: coordStep,
        turnId,
        replyText: "抱歉，无法完成该请求。",
        stopReason: "refusal",
        usage: { input: 900, output: 45, cached: 0, reasoning: null },
        usageKnown: true,
        stepStatus: "incomplete",
        reasonCode: "turnRefusal",
        errorText: "模型拒答（stopReason=refusal），未标为成功。",
        nowMs,
        emitEvents,
      });
      run.status = "failed";
      run.reasonCode = "turnRefusal";
      run.error = coordStep.error;
      run.result = buildResultFromSteps(
        "failed",
        "协调回合拒答，未取得可用结果",
        run.steps,
        nowMs,
      );
    } else if (goal.includes("[mock:max-tokens]")) {
      finishManagedStepTurn({
        task,
        step: coordStep,
        turnId,
        replyText: "检查结论（在输出中途被截断）...",
        stopReason: "maxTokens",
        usage: { input: 1800, output: 4096, cached: 200, reasoning: null },
        usageKnown: true,
        stepStatus: "incomplete",
        reasonCode: "turnMaxTokens",
        errorText: "输出因 MaxTokens 截断，记为未完成。",
        nowMs,
        emitEvents,
      });
      run.status = "failed";
      run.reasonCode = "turnMaxTokens";
      run.error = coordStep.error;
      run.result = buildResultFromSteps(
        "failed",
        "协调回合达到 MaxTokens 截断，未完成",
        run.steps,
        nowMs,
      );
    } else if (goal.includes("[mock:error]")) {
      finishManagedStepTurn({
        task,
        step: coordStep,
        turnId,
        replyText: null,
        stopReason: "error",
        usage: null,
        usageKnown: false,
        stepStatus: "failed",
        reasonCode: "turnError",
        errorText: "协调 Agent 进程返回协议错误。",
        nowMs,
        emitEvents,
      });
      run.status = "failed";
      run.reasonCode = "turnError";
      run.error = coordStep.error;
      run.result = buildResultFromSteps(
        "failed",
        "协调回合执行失败",
        run.steps,
        nowMs,
      );
    } else {
      const answerText = `已完成「${bot.name}」直接核对（基线 ${DEFAULT_BASE_COMMIT.slice(0, 7)}，应用记忆版本 ${memoryRevision.slice(0, 8)}）：\n1. 已逐条核对目标「${truncateGoalPreview(goal)}」。\n2. 未修改 docs/STATUS.md；未运行验收脚本（标注未验证）。`;
      finishManagedStepTurn({
        task,
        step: coordStep,
        turnId,
        replyText: answerText,
        stopReason: "endTurn",
        usage: { input: 1420, output: 380, cached: 512, reasoning: 120 },
        usageKnown: true,
        stepStatus: "completed",
        nowMs,
        emitEvents,
      });
      run.status = "review";
      run.result = buildResultFromSteps(
        "succeeded",
        "直接答复已完成（未运行验收脚本，等待用户审阅）",
        run.steps,
        nowMs,
        "未执行项目验收脚本，请人工核对后决定是否验收。",
      );
    }
    run.revision += 1;
    run.updatedAt = nowMs;
  }

  function completePlanCoordinatorStep(params: {
    bot: BotProfile;
    run: BotRun;
    coordStep: BotStep;
    task: Task;
    turnId: TurnId;
    nowMs: number;
    emitEvents: boolean;
  }): void {
    const { bot, run, coordStep, task, turnId, nowMs, emitEvents } = params;
    const goal = run.goal;

    if (goal.includes("[mock:invalid-plan]")) {
      const rawInvalid =
        '好的，我建议这样执行：\n{"version":1,"autoApprove":true,"items":[]}';
      finishManagedStepTurn({
        task,
        step: coordStep,
        turnId,
        replyText: rawInvalid,
        stopReason: "endTurn",
        usage: { input: 1120, output: 95, cached: 256, reasoning: null },
        usageKnown: true,
        stepStatus: "failed",
        reasonCode: "planParseFailed",
        errorText:
          "协调器输出包含额外文本与未知字段，计划解析已拒绝（不自动重试）。",
        nowMs,
        emitEvents,
      });
      run.status = "failed";
      run.reasonCode = "planParseFailed";
      run.error = coordStep.error;
      run.rawPlanOutput = rawInvalid;
      run.result = buildResultFromSteps(
        "failed",
        "计划解析失败：保留原始回复供检查与重开",
        run.steps,
        nowMs,
      );
      run.revision += 1;
      run.updatedAt = nowMs;
      return;
    }

    if (bot.workers.length === 0) {
      finishManagedStepTurn({
        task,
        step: coordStep,
        turnId,
        replyText: '{"version":1,"items":[]}',
        stopReason: "endTurn",
        usage: { input: 980, output: 40, cached: 120, reasoning: null },
        usageKnown: true,
        stepStatus: "failed",
        reasonCode: "planUnauthorizedTarget",
        errorText:
          "当前 Bot 未配置任何可用 Worker 白名单目标，无法生成可执行计划。",
        nowMs,
        emitEvents,
      });
      run.status = "failed";
      run.reasonCode = "planUnauthorizedTarget";
      run.error = coordStep.error;
      run.result = buildResultFromSteps(
        "failed",
        "无可用 Worker 白名单目标，计划被拒绝",
        run.steps,
        nowMs,
      );
      run.revision += 1;
      run.updatedAt = nowMs;
      return;
    }

    const targetA = bot.workers[0];
    const targetB = bot.workers[1] ?? bot.workers[0];
    const draftItems: BotPlanItem[] = [
      {
        id: ulid(),
        title: "核对任务卡与交接证据",
        targetKey: targetA.key,
        prompt: `围绕目标「${truncateGoalPreview(goal)}」逐条核对任务卡验收标准与交接证据，列出缺失项。`,
        resolvedTarget: structuredClone(targetA),
      },
      {
        id: ulid(),
        title: "核对测试覆盖与回归记录",
        targetKey: targetB.key,
        prompt: `围绕目标「${truncateGoalPreview(goal)}」检查测试覆盖与回归命令结果，列出未验证边界。`,
        resolvedTarget: structuredClone(targetB),
      },
    ];
    const planItems = draftItems.slice(
      0,
      Math.min(draftItems.length, bot.limits.maxWorkers),
    );
    const plan: BotPlan = {
      version: BOT_PLAN_SCHEMA_VERSION,
      items: planItems,
    };
    const rawPlanJson = JSON.stringify({
      version: BOT_PLAN_SCHEMA_VERSION,
      items: planItems.map(({ title, targetKey, prompt }) => ({
        title,
        targetKey,
        prompt,
      })),
    });

    finishManagedStepTurn({
      task,
      step: coordStep,
      turnId,
      replyText: rawPlanJson,
      stopReason: "endTurn",
      usage: { input: 1580, output: 240, cached: 440, reasoning: 95 },
      usageKnown: true,
      stepStatus: "completed",
      nowMs,
      emitEvents,
    });
    coordStep.summary = `已建议 ${planItems.length} 项子任务，等待用户删改并确认（确认前零 Worker）。`;
    run.plan = plan;
    run.status = "awaitingPlan";
    run.revision += 1;
    run.updatedAt = nowMs;
  }

  function finalizeWorkerStep(params: {
    run: BotRun;
    step: BotStep;
    idx: number;
    workerCount: number;
    task: Task;
    turnId: TurnId;
    nowMs: number;
    emitEvents: boolean;
  }): void {
    const { run, step, idx, workerCount, task, turnId, nowMs, emitEvents } =
      params;
    const goal = run.goal;

    const pushPendingEvent = (event: TaskEvent) => {
      if (emitEvents) {
        const env = ctx.emitTaskEvent(task, turnId, event);
        step.afterSeq = env.seq;
      } else {
        const seq = task.lastEventSeq + 1;
        task.lastEventSeq = seq;
        task.updatedAt = nowMs;
        const env: TaskEventEnvelope = {
          taskId: task.id,
          seq,
          ts: nowMs,
          turnId,
          event,
        };
        ctx.eventsByTask.get(task.id)?.push(env);
        step.afterSeq = seq;
      }
    };

    const needsApproval =
      (goal.includes("[mock:approval]") ||
        goal.includes("[mock:approval-and-question]")) &&
      idx === 0;
    const needsQuestion =
      (goal.includes("[mock:question]") && idx === 0) ||
      (goal.includes("[mock:approval-and-question]") && idx === 1);

    if (needsApproval) {
      const reqId = `perm-bot-${step.id}`;
      step.status = "waitingApproval";
      step.waitingRequestId = reqId;
      task.status = "awaitingApproval";
      task.updatedAt = nowMs;
      const options = [
        { id: "allow", label: "允许一次", kind: "allowOnce" as const },
        { id: "deny", label: "拒绝", kind: "rejectOnce" as const },
      ];
      const pending: PendingApproval = {
        taskId: task.id,
        taskTitle: task.title,
        provider: task.provider,
        requestId: reqId,
        title: `Bot 步骤「${step.title}」请求执行只读检查命令`,
        detail: "git diff --stat HEAD",
        options,
        requestedAt: nowMs,
      };
      ctx.pendingApprovals.set(`${task.id}:${reqId}`, pending);
      pushPendingEvent({
        type: "permissionRequested",
        requestId: reqId,
        itemId: `tool-${step.id}`,
        title: pending.title,
        detail: pending.detail,
        options,
      });
      if (emitEvents) {
        ctx.emitTaskUpdated(task);
      }
      return;
    }

    if (needsQuestion) {
      const reqId = `quest-bot-${step.id}`;
      step.status = "waitingQuestion";
      step.waitingRequestId = reqId;
      task.status = "awaitingApproval";
      task.updatedAt = nowMs;
      const questions = [
        {
          id: "q1",
          header: "核对范围",
          prompt: "本次检查是否同时核对历史归档交接说明？",
          options: [
            {
              id: "current_only",
              label: "仅检查当前工作包",
              description: "聚焦本次变更与验收证据",
              recommended: true,
            },
            {
              id: "include_prev",
              label: "同时对比上一个交接",
              description: "额外核对依赖链上下文",
              recommended: false,
            },
          ],
          multiSelect: false,
          allowOther: true,
          isSecret: false,
        },
      ];
      const pendingQ: PendingQuestion = {
        taskId: task.id,
        taskTitle: task.title,
        provider: task.provider,
        requestId: reqId,
        itemId: `qitem-${step.id}`,
        title: `Bot 步骤「${step.title}」需要确认范围`,
        mode: "blockingRpc",
        questions,
        requestedAt: nowMs,
      };
      ctx.pendingQuestions.set(`${task.id}:${reqId}`, pendingQ);
      pushPendingEvent({
        type: "questionRequested",
        requestId: reqId,
        itemId: pendingQ.itemId,
        title: pendingQ.title,
        mode: "blockingRpc",
        questions,
      });
      if (emitEvents) {
        ctx.emitTaskUpdated(task);
      }
      return;
    }

    if (
      goal.includes("[mock:executing]") ||
      goal.includes("[mock:unverified-stop]")
    ) {
      return;
    }

    if (goal.includes("[mock:partial]") && idx === workerCount - 1) {
      finishManagedStepTurn({
        task,
        step,
        turnId,
        replyText: "检查未完整输出即到达上限...",
        stopReason: "maxTokens",
        usage: null,
        usageKnown: false,
        stepStatus: "incomplete",
        reasonCode: "turnMaxTokens",
        errorText:
          "该 Worker 因达到 MaxTokens 截断未完成，且未上报 Token 用量。",
        nowMs,
        emitEvents,
      });
      return;
    }

    if (goal.includes("[mock:partial-error]") && idx === workerCount - 1) {
      finishManagedStepTurn({
        task,
        step,
        turnId,
        replyText: null,
        stopReason: "error",
        usage: null,
        usageKnown: false,
        stepStatus: "failed",
        reasonCode: "turnError",
        errorText: "该 Worker 执行异常退出。",
        nowMs,
        emitEvents,
      });
      return;
    }

    finishManagedStepTurn({
      task,
      step,
      turnId,
      replyText: `子任务「${step.title}」已在独立 Worktree (${step.worktreeBranch}) 完成核对，未发现范围越界。`,
      stopReason: "endTurn",
      usage: {
        input: 2000 + idx * 350,
        output: 420 + idx * 80,
        cached: 600,
        reasoning: 100,
      },
      usageKnown: true,
      stepStatus: "completed",
      diff:
        idx === 0
          ? {
              path: "docs/handoff/check-notes.md",
              unified:
                "--- a/docs/handoff/check-notes.md\n+++ b/docs/handoff/check-notes.md\n@@ -1,2 +1,4 @@\n # Check Notes\n+- 验收证据逐条对齐\n+- STATUS.md 保持未改动\n",
              additions: 2,
              deletions: 0,
            }
          : undefined,
      nowMs,
      emitEvents,
    });
  }

  function cancelRunInternal(
    run: BotRun,
    reasonCode: BotReasonCode,
    nowMs: number,
  ): { outcome: BotStopOutcome; affectedTaskIds: TaskId[] } {
    cancelAsyncTransition(run.id);
    if (!runOccupiesSlot(run.status)) {
      return { outcome: "stopped", affectedTaskIds: [] };
    }

    const affectedTaskIds: TaskId[] = [];
    // Repeated cancel/stopAll cannot escape `reconciling`; explicit `bot_run_reconcile` is required.
    if (run.status === "reconciling" && reasonCode !== "workspaceMissing") {
      for (const step of run.steps) {
        if (stepIsActive(step.status) && step.taskId) {
          affectedTaskIds.push(step.taskId);
        }
      }
      return { outcome: "unverified", affectedTaskIds };
    }

    if (
      run.goal.includes("[mock:unverified-stop]") &&
      (run.status === "executing" || run.status === "planning")
    ) {
      run.status = "reconciling";
      run.reasonCode = "stopUnverified";
      run.error = "已发送取消信号，但无法证实远端或子进程已退出（待核实）。";
      for (const step of run.steps) {
        if (stepIsActive(step.status)) {
          step.status = "reconciling";
          step.reasonCode = "stopUnverified";
          step.error = "停止状态待核实，保留关联任务与 Worktree 供人工检查。";
          step.waitingRequestId = undefined;
          if (step.taskId) {
            ctx.clearPendingForTask(step.taskId);
            affectedTaskIds.push(step.taskId);
          }
        }
      }
      run.revision += 1;
      run.updatedAt = nowMs;
      return { outcome: "unverified", affectedTaskIds };
    }

    for (const step of run.steps) {
      if (!stepIsActive(step.status)) continue;
      if (step.taskId) {
        affectedTaskIds.push(step.taskId);
        ctx.clearPendingForTask(step.taskId);
        const task = ctx.tasks.get(step.taskId);
        if (task) {
          ctx.emitTaskEvent(task, step.turnId ?? null, {
            type: "turnCompleted",
            turnId: step.turnId ?? "turn-cancelled",
            stopReason: "cancelled",
            usage: null,
            durationMs: 250,
          });
          task.status = "cancelled";
          task.updatedAt = nowMs;
          ctx.emitTaskUpdated(task);
        }
      }
      step.status = "cancelled";
      step.stopReason = step.startedAt != null ? "cancelled" : undefined;
      step.reasonCode = reasonCode;
      step.waitingRequestId = undefined;
      step.finishedAt = nowMs;
    }

    run.status = "cancelled";
    run.reasonCode = reasonCode;
    run.error = undefined;
    run.result = buildResultFromSteps(
      "cancelled",
      reasonCode === "botDisabledCancelled"
        ? "因 Bot 已停用，未启动步骤或待确认计划已取消"
        : "用户已取消本次委托",
      run.steps,
      nowMs,
    );
    run.revision += 1;
    run.updatedAt = nowMs;
    return { outcome: "stopped", affectedTaskIds };
  }

  function seedInitialState(): void {
    clearAllAsyncTransitions();
    bots.clear();
    memories.clear();
    runs.clear();
    runIdByRequestKey.clear();
    stepRefByTaskId.clear();
    for (const taskId of managedTaskIds) {
      ctx.clearPendingForTask(taskId);
      ctx.tasks.delete(taskId);
      ctx.eventsByTask.delete(taskId);
      ctx.diffsByTask.delete(taskId);
    }
    managedTaskIds.clear();

    if (!seedDefault) return;
    const braidWs = ctx.workspaces.get("ws-braid");
    if (!braidWs) return;

    const initialMarkdown =
      "交接要逐条列验收证据，保留 docs/STATUS.md 给合并者更新。\n";
    const memRev = sha256Hex(initialMarkdown);
    const bot: BotProfile = {
      id: SEED_BOT_ID,
      revision: 1,
      name: "交接检查员",
      avatar: "clipboardCheck",
      purpose: "核对工作包交接文档、验收标准证据与测试覆盖，列出缺口。",
      rules:
        "1. 绝不修改 docs/STATUS.md。\n2. 未运行验收脚本一律标注未验证。\n3. 仅基于已提交 Git 基线核对。",
      workspaceId: braidWs.id,
      workspaceName: braidWs.name,
      workspaceMissing: false,
      coordinator: {
        key: "coordinator",
        label: "协调 Agent",
        provider: "agy",
        model: "gemini-4-neon",
        effort: "high",
      },
      workers: [
        {
          key: "reviewer",
          label: "任务卡核对",
          provider: "codex",
          model: "gpt-5.3-codex",
          effort: "high",
        },
        {
          key: "tester",
          label: "测试覆盖核对",
          provider: "mock",
          model: "mock-fast",
          effort: "medium",
        },
      ],
      limits: {
        maxWorkers: BOT_LIMITS.defaultMaxWorkers,
        maxParallel: BOT_LIMITS.defaultMaxParallel,
        timeoutMinutes: BOT_LIMITS.defaultTimeoutMinutes,
        dailySteps: BOT_LIMITS.defaultDailySteps,
        dailyTokens: 500_000,
      },
      enabled: true,
      archived: false,
      memoryRevision: memRev,
      createdAt: SEED_BASE_TS,
      updatedAt: SEED_BASE_TS + 60_000,
    };
    bots.set(bot.id, bot);
    memories.set(bot.id, {
      markdown: initialMarkdown,
      revision: memRev,
      byteLen: utf8ByteLength(initialMarkdown),
      updatedAt: SEED_BASE_TS + 30_000,
    });

    // Seed one historical accepted direct-answer run from an earlier UTC day so fresh daily quota starts at 0.
    const seedRunTs = SEED_BASE_TS - MS_PER_DAY;
    const seedRunId = "01JRUN00000000000000000000";
    const seedStep: BotStep = {
      id: "01JSTP00000000000000000000",
      runId: seedRunId,
      kind: "coordinator",
      ordinal: 0,
      title: "交接检查员 · 直接答复",
      target: structuredClone(bot.coordinator),
      taskId: "task-bot-seed-answer-0",
      turnId: "turn-bot-seed-answer-0",
      afterSeq: 0,
      status: "completed",
      usageKnown: true,
      taskMissing: false,
      billingDay: utcDayFromMs(seedRunTs),
      startedAt: seedRunTs,
      finishedAt: seedRunTs + 8_000,
    };
    const seedRun: BotRun = {
      id: seedRunId,
      botId: bot.id,
      requestId: "01JREQ00000000000000000000",
      revision: 3,
      mode: "answer",
      goal: "核对 WP-152 交接证据与测试记录。",
      profileRevision: 1,
      memoryRevision: memRev,
      workspaceId: bot.workspaceId,
      baseCommit: DEFAULT_BASE_COMMIT,
      baseBranch: "main",
      status: "accepted",
      steps: [seedStep],
      acceptedAt: seedRunTs + 15_000,
      createdAt: seedRunTs,
      updatedAt: seedRunTs + 15_000,
    };
    const { task, turnId } = createManagedTaskForStep({
      bot,
      run: seedRun,
      step: seedStep,
      promptText: seedRun.goal,
      initialStatus: "idle",
      nowMs: seedRunTs,
      emitEvents: false,
    });
    finishManagedStepTurn({
      task,
      step: seedStep,
      turnId,
      replyText:
        "已核对 WP-152 交接说明：验收命令与测试结果齐全，未改动 STATUS.md。",
      stopReason: "endTurn",
      usage: { input: 1480, output: 320, cached: 400, reasoning: 80 },
      usageKnown: true,
      stepStatus: "completed",
      nowMs: seedRunTs + 8_000,
      emitEvents: false,
    });
    task.unread = false;
    seedRun.result = buildResultFromSteps(
      "succeeded",
      "直接答复已完成（用户已验收）",
      seedRun.steps,
      seedRunTs + 8_000,
      "未执行项目验收脚本，由用户人工核对后验收。",
    );
    runs.set(seedRun.id, {
      run: seedRun,
      requestFingerprint: canonicalStartFingerprint({
        botId: bot.id,
        requestId: seedRun.requestId,
        mode: seedRun.mode,
        goal: seedRun.goal,
        expectedProfileRevision: 1,
        expectedMemoryRevision: memRev,
      }),
    });
    runIdByRequestKey.set(`${bot.id}:${seedRun.requestId}`, seedRun.id);
  }

  seedInitialState();

  const api: BotApiMethods = {
    botList: async (includeArchived = false): Promise<BotSummary[]> => {
      const nowMs = now();
      return [...bots.values()]
        .filter((bot) => includeArchived || !bot.archived)
        .sort((a, b) =>
          b.updatedAt !== a.updatedAt
            ? b.updatedAt - a.updatedAt
            : a.id < b.id
              ? 1
              : -1,
        )
        .map((bot) => buildBotSummary(bot, nowMs));
    },

    botGet: async (botId: BotId): Promise<BotProfile> => {
      const bot = requireBot(botId);
      const memory = getMemoryRecord(bot.id);
      return structuredClone({ ...bot, memoryRevision: memory.revision });
    },

    botSave: async (input: BotSaveInput): Promise<BotProfile> => {
      const nowMs = now();
      const name = input.name.trim();
      const purpose = input.purpose.trim();
      const rules = input.rules ?? "";
      if (name.length === 0) {
        throw makeBotError("conflict", "validationFailed", "Bot 名称不能为空");
      }
      if (utf8ByteLength(name) > BOT_LIMITS.maxNameBytes) {
        throw makeBotError(
          "conflict",
          "byteLimitExceeded",
          `Bot 名称超出 ${BOT_LIMITS.maxNameBytes} 字节上限`,
        );
      }
      if (purpose.length === 0) {
        throw makeBotError("conflict", "validationFailed", "Bot 职责不能为空");
      }
      if (utf8ByteLength(purpose) > BOT_LIMITS.maxPurposeBytes) {
        throw makeBotError(
          "conflict",
          "byteLimitExceeded",
          `Bot 职责超出 ${BOT_LIMITS.maxPurposeBytes} 字节上限`,
        );
      }
      if (utf8ByteLength(rules) > BOT_LIMITS.maxRulesBytes) {
        throw makeBotError(
          "conflict",
          "byteLimitExceeded",
          `Bot 规则超出 ${BOT_LIMITS.maxRulesBytes} 字节上限`,
        );
      }
      if (containsSecretPattern(purpose) || containsSecretPattern(rules)) {
        throw makeBotError(
          "conflict",
          "secretDetected",
          "检测到疑似密钥或凭据片段，已拒绝保存；请清理后再重试。",
        );
      }

      const limits = normalizeLimits(input.limits);
      validateLimits(limits);

      const coordinator = normalizeTarget(input.coordinator);
      const workers = (input.workers ?? []).map(normalizeTarget);
      if (workers.length > BOT_LIMITS.maxWorkerTargets) {
        throw makeBotError(
          "conflict",
          "validationFailed",
          `Worker 目标数量不能超过 ${BOT_LIMITS.maxWorkerTargets}`,
        );
      }
      const seenKeys = new Set<string>([coordinator.key]);
      for (const worker of workers) {
        if (seenKeys.has(worker.key)) {
          throw makeBotError(
            "conflict",
            "duplicateTargetKey",
            `目标 key '${worker.key}' 重复`,
          );
        }
        seenKeys.add(worker.key);
      }

      if (!input.id) {
        if (input.expectedRevision != null) {
          throw makeBotError(
            "conflict",
            "revisionMismatch",
            "新建 Bot 不应传入 expectedRevision",
          );
        }
        const ws = ctx.workspaces.get(input.workspaceId);
        if (!ws) {
          throw makeBotError(
            "not_found",
            "workspaceMissing",
            `工作区 '${input.workspaceId}' 不存在`,
          );
        }
        if (!ws.isGit) {
          throw makeBotError(
            "conflict",
            "workspaceNotGit",
            "首版 Bot 仅支持绑定已初始化的 Git 工作区",
          );
        }
        const hostId = ws.sshHostId ?? null;
        validateTargetAvailability(coordinator, hostId);
        for (const worker of workers) {
          validateTargetAvailability(worker, hostId);
        }

        const id = ulid();
        const profile: BotProfile = {
          id,
          revision: 1,
          name,
          avatar: input.avatar ?? "bot",
          purpose,
          rules,
          workspaceId: ws.id,
          workspaceName: ws.name,
          ...(hostId ? { sshHostId: hostId } : {}),
          workspaceMissing: false,
          coordinator,
          workers,
          limits,
          enabled: input.enabled ?? true,
          archived: input.archived ?? false,
          memoryRevision: BOT_EMPTY_MEMORY_REVISION,
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        bots.set(id, profile);
        memories.set(id, {
          markdown: "",
          revision: BOT_EMPTY_MEMORY_REVISION,
          byteLen: 0,
          updatedAt: null,
        });
        return structuredClone(profile);
      }

      // Existing Bot update
      const existing = requireBot(input.id);
      if (input.expectedRevision !== existing.revision) {
        throw makeBotError(
          "conflict",
          "revisionMismatch",
          `Bot 配置版本已变更（期望 ${input.expectedRevision ?? "null"}，当前 ${existing.revision}），请重新加载后再保存。`,
        );
      }
      if (input.workspaceId !== existing.workspaceId) {
        throw makeBotError(
          "conflict",
          "workspaceImmutable",
          "Bot 创建后不可更改绑定项目；如需换项目请新建 Bot。",
        );
      }

      const nextEnabled = input.enabled ?? existing.enabled;
      const nextArchived = input.archived ?? existing.archived;

      if (existing.workspaceMissing) {
        if (!nextArchived || nextEnabled) {
          throw makeBotError(
            "conflict",
            "workspaceMissing",
            "原绑定项目已缺失，仅允许查看历史或归档该 Bot。",
          );
        }
      }

      const activeRun = findActiveRunForBot(existing.id);
      if (activeRun) {
        const configMutated =
          name !== existing.name ||
          (input.avatar ?? existing.avatar) !== existing.avatar ||
          purpose !== existing.purpose ||
          rules !== existing.rules ||
          JSON.stringify(coordinator) !==
            JSON.stringify(existing.coordinator) ||
          JSON.stringify(workers) !== JSON.stringify(existing.workers) ||
          JSON.stringify(limits) !== JSON.stringify(existing.limits) ||
          nextArchived !== existing.archived;
        if (configMutated || nextEnabled) {
          throw makeBotError(
            "conflict",
            "activeRunExists",
            "Bot 当前存在活动中的委托，仅允许停用（enabled=false），禁止归档或修改执行配置。",
          );
        }
        // Disabling while active: cancel awaitingPlan or unstarted steps; running steps finish cleanly.
        if (activeRun.status === "awaitingPlan") {
          cancelRunInternal(activeRun, "botDisabledCancelled", nowMs);
        } else {
          for (const step of activeRun.steps) {
            if (step.status === "reserved" || step.status === "preparing") {
              step.status = "cancelled";
              step.reasonCode = "botDisabledCancelled";
              step.finishedAt = nowMs;
            }
          }
          activeRun.revision += 1;
          activeRun.updatedAt = nowMs;
          settleRunIfAllWorkersFinished(activeRun, nowMs);
        }
      } else if (!nextArchived && !existing.workspaceMissing) {
        const ws = ctx.workspaces.get(existing.workspaceId);
        if (!ws) {
          existing.workspaceMissing = true;
          throw makeBotError(
            "conflict",
            "workspaceMissing",
            "原绑定项目已缺失，仅允许归档该 Bot。",
          );
        }
        const hostId = ws.sshHostId ?? null;
        if (hostId !== (existing.sshHostId ?? null)) {
          throw makeBotError(
            "conflict",
            "workspaceHostMismatch",
            "工作区主机与 Bot 绑定主机不一致。",
          );
        }
        validateTargetAvailability(coordinator, hostId);
        for (const worker of workers) {
          validateTargetAvailability(worker, hostId);
        }
      }

      const memory = getMemoryRecord(existing.id);
      const updated: BotProfile = {
        ...existing,
        revision: existing.revision + 1,
        name,
        avatar: input.avatar ?? existing.avatar,
        purpose,
        rules,
        coordinator,
        workers,
        limits,
        enabled: nextArchived ? false : nextEnabled,
        archived: nextArchived,
        memoryRevision: memory.revision,
        updatedAt: nowMs,
      };
      bots.set(existing.id, updated);
      return structuredClone(updated);
    },

    botMemoryGet: async (botId: BotId): Promise<BotMemory> => {
      requireBot(botId);
      const mem = getMemoryRecord(botId);
      return {
        botId,
        markdown: mem.markdown,
        revision: mem.revision,
        byteLen: mem.byteLen,
        ...(mem.updatedAt != null ? { updatedAt: mem.updatedAt } : {}),
      };
    },

    botMemorySave: async (input: BotMemorySaveInput): Promise<BotMemory> => {
      const bot = requireBot(input.botId);
      if (bot.workspaceMissing) {
        throw makeBotError(
          "conflict",
          "workspaceMissing",
          "原绑定项目已缺失，禁止修改长期记忆。",
        );
      }
      if (bot.archived) {
        throw makeBotError(
          "conflict",
          "botArchived",
          "已归档 Bot 禁止修改记忆，请先恢复。",
        );
      }
      if (findActiveRunForBot(bot.id)) {
        throw makeBotError(
          "conflict",
          "activeRunExists",
          "Bot 当前存在活动中的委托，禁止修改长期记忆。",
        );
      }
      const current = getMemoryRecord(bot.id);
      if (input.expectedRevision !== current.revision) {
        throw makeBotError(
          "conflict",
          "memoryConflict",
          "记忆内容已发生变化（版本冲突），请重新加载后再合并保存。",
        );
      }
      const byteLen = utf8ByteLength(input.markdown);
      if (byteLen > BOT_LIMITS.maxMemoryBytes) {
        throw makeBotError(
          "conflict",
          "byteLimitExceeded",
          `记忆正文共 ${byteLen} 字节，超出 ${BOT_LIMITS.maxMemoryBytes} 字节上限，请缩减后保存。`,
        );
      }
      if (containsSecretPattern(input.markdown)) {
        throw makeBotError(
          "conflict",
          "secretDetected",
          "记忆中检测到疑似密钥或私钥内容，已拒绝保存；请清理敏感信息后重试。",
        );
      }
      const revision =
        byteLen === 0 ? BOT_EMPTY_MEMORY_REVISION : sha256Hex(input.markdown);
      const nowMs = now();
      const next: StoredBotMemory = {
        markdown: input.markdown,
        revision,
        byteLen,
        updatedAt: nowMs,
      };
      memories.set(bot.id, next);
      bot.memoryRevision = revision;
      bot.updatedAt = nowMs;
      return {
        botId: bot.id,
        markdown: next.markdown,
        revision: next.revision,
        byteLen: next.byteLen,
        updatedAt: nowMs,
      };
    },

    botRunStart: async (input: BotRunStartInput): Promise<BotRun> => {
      const bot = requireBot(input.botId);
      const requestId = input.requestId.trim();
      const goal = input.goal.trim();

      if (requestId.length === 0) {
        throw makeBotError(
          "conflict",
          "validationFailed",
          "requestId 不能为空",
        );
      }
      if (utf8ByteLength(requestId) > BOT_LIMITS.maxRequestIdBytes) {
        throw makeBotError(
          "conflict",
          "byteLimitExceeded",
          `requestId 超出 ${BOT_LIMITS.maxRequestIdBytes} 字节上限`,
        );
      }
      if (goal.length === 0) {
        throw makeBotError("conflict", "validationFailed", "委托目标不能为空");
      }
      if (utf8ByteLength(goal) > BOT_LIMITS.maxGoalBytes) {
        throw makeBotError(
          "conflict",
          "byteLimitExceeded",
          `委托目标超出 ${BOT_LIMITS.maxGoalBytes} 字节上限`,
        );
      }
      if (containsSecretPattern(goal)) {
        throw makeBotError(
          "conflict",
          "secretDetected",
          "委托目标包含疑似密钥内容，已拒绝发起。",
        );
      }

      // 1. Idempotency check BEFORE slot / version checks (§4.1).
      const reqKey = `${bot.id}:${requestId}`;
      const fingerprint = canonicalStartFingerprint(input);
      const existingRunId = runIdByRequestKey.get(reqKey);
      if (existingRunId) {
        const existingRec = runs.get(existingRunId);
        if (existingRec) {
          if (existingRec.requestFingerprint === fingerprint) {
            return structuredClone(existingRec.run);
          }
          throw makeBotError(
            "conflict",
            "idempotencyConflict",
            `requestId '${requestId}' 已被不同内容的委托占用。`,
          );
        }
      }

      // 2. Bot, workspace, host, revision, slot, and daily quota checks.
      if (bot.archived) {
        throw makeBotError(
          "conflict",
          "botArchived",
          "已归档 Bot 无法发起委托",
        );
      }
      if (!bot.enabled) {
        throw makeBotError("conflict", "botDisabled", "Bot 已停用，禁止新派发");
      }
      const ws = ctx.workspaces.get(bot.workspaceId);
      if (bot.workspaceMissing || !ws) {
        bot.workspaceMissing = true;
        throw makeBotError(
          "conflict",
          "workspaceMissing",
          "绑定的项目工作区已缺失，无法启动委托。",
        );
      }
      if (!ws.isGit) {
        throw makeBotError(
          "conflict",
          "workspaceNotGit",
          "工作区不是有效 Git 仓库。",
        );
      }
      const hostId = ws.sshHostId ?? null;
      if (hostId !== (bot.sshHostId ?? null)) {
        throw makeBotError(
          "conflict",
          "workspaceHostMismatch",
          "工作区主机与 Bot 配置不匹配。",
        );
      }
      validateTargetAvailability(bot.coordinator, hostId);

      const memory = getMemoryRecord(bot.id);
      if (input.expectedProfileRevision !== bot.revision) {
        throw makeBotError(
          "conflict",
          "revisionMismatch",
          `Bot 配置版本已过期（期望 ${input.expectedProfileRevision}，当前 ${bot.revision}），请刷新后重试。`,
        );
      }
      if (input.expectedMemoryRevision !== memory.revision) {
        throw makeBotError(
          "conflict",
          "memoryConflict",
          "Bot 记忆版本已变更，请刷新记忆状态后再发起委托。",
        );
      }
      if (findActiveRunForBot(bot.id)) {
        throw makeBotError(
          "conflict",
          "activeRunExists",
          "该 Bot 已有活动中的委托，请等待完成或取消后再发起新委托。",
        );
      }

      const nowMs = now();
      const daily = computeDailyQuotaUsage(bot, nowMs);
      if (daily.stepsUsed + 1 > daily.stepsLimit) {
        throw makeBotError(
          "conflict",
          "dailyStepLimitReached",
          `已达到今日 UTC ${daily.stepsLimit} Step 配额上限（将于次日 00:00 UTC 重置）。`,
        );
      }
      if (bot.limits.dailyTokens != null) {
        if (daily.stepsUsed > 0 && daily.tokenCompleteness !== "complete") {
          throw makeBotError(
            "conflict",
            "tokenUsageIncomplete",
            "已配置每日 Token 阈值但今日存在未上报用量的步骤，已阻止新派发，请检查或调整阈值。",
          );
        }
        if (daily.tokensUsed >= bot.limits.dailyTokens) {
          throw makeBotError(
            "conflict",
            "dailyTokenLimitReached",
            `今日已消耗 ${daily.tokensUsed} Tokens，达到每日阈值 ${bot.limits.dailyTokens}。`,
          );
        }
      }

      const runId = ulid();
      const stepId = ulid();
      const baseBranch = ctx.workspaceBranches.get(ws.id)?.current ?? "main";
      const billingDay = utcDayFromMs(nowMs);

      const coordStep: BotStep = {
        id: stepId,
        runId,
        kind: "coordinator",
        ordinal: 0,
        title: `${bot.name} · ${input.mode === "plan" ? "规划协调" : "直接答复"}`,
        target: structuredClone(bot.coordinator),
        afterSeq: 0,
        status: "running",
        usageKnown: false,
        taskMissing: false,
        billingDay,
        startedAt: nowMs,
      };

      const run: BotRun = {
        id: runId,
        botId: bot.id,
        requestId,
        revision: 1,
        mode: input.mode,
        goal,
        profileRevision: bot.revision,
        memoryRevision: memory.revision,
        workspaceId: bot.workspaceId,
        baseCommit: DEFAULT_BASE_COMMIT,
        baseBranch,
        status: "planning",
        steps: [coordStep],
        createdAt: nowMs,
        updatedAt: nowMs,
      };

      runs.set(runId, { run, requestFingerprint: fingerprint });
      runIdByRequestKey.set(reqKey, runId);

      const { task, turnId } = createManagedTaskForStep({
        bot,
        run,
        step: coordStep,
        promptText: `[Bot: ${bot.name}]\n${goal}`,
        initialStatus: "running",
        nowMs,
        emitEvents: true,
      });

      // Deterministic scenario dispatch (zero real timers).
      if (goal.includes("[mock:planning]")) {
        return structuredClone(run);
      }

      if (goal.includes("[mock:reconciling]")) {
        coordStep.status = "reconciling";
        coordStep.reasonCode = "reconciliationPending";
        coordStep.error = "重启恢复核对中（待核实），禁止隐式重发。";
        run.status = "reconciling";
        run.reasonCode = "reconciliationPending";
        run.error = "协调回合状态待核实，请人工检查后重开。";
        run.revision += 1;
        run.updatedAt = nowMs;
        return structuredClone(run);
      }

      if (input.mode === "answer") {
        if (goal.includes("[mock:async-answer]")) {
          scheduleAsyncTransition(runId, "planning", () => {
            const currentRec = runs.get(runId);
            if (currentRec?.run.status !== "planning") return;
            const currentBot = bots.get(currentRec.run.botId);
            const currentStep = currentRec.run.steps[0];
            const currentTask = currentStep?.taskId
              ? ctx.tasks.get(currentStep.taskId)
              : undefined;
            if (
              !currentBot ||
              !currentStep ||
              currentStep.status !== "running" ||
              !currentTask
            ) {
              return;
            }
            completeAnswerCoordinatorStep({
              bot: currentBot,
              memoryRevision: currentRec.run.memoryRevision,
              run: currentRec.run,
              coordStep: currentStep,
              task: currentTask,
              turnId: currentStep.turnId ?? turnId,
              nowMs: now(),
              emitEvents: shouldEmitAsyncEvents(currentRec.run.goal),
            });
          });
          return structuredClone(run);
        }
        completeAnswerCoordinatorStep({
          bot,
          memoryRevision: memory.revision,
          run,
          coordStep,
          task,
          turnId,
          nowMs,
          emitEvents: true,
        });
        return structuredClone(run);
      }

      // Plan mode
      if (goal.includes("[mock:async-plan]")) {
        scheduleAsyncTransition(runId, "planning", () => {
          const currentRec = runs.get(runId);
          if (currentRec?.run.status !== "planning") return;
          const currentBot = bots.get(currentRec.run.botId);
          const currentStep = currentRec.run.steps[0];
          const currentTask = currentStep?.taskId
            ? ctx.tasks.get(currentStep.taskId)
            : undefined;
          if (
            !currentBot ||
            !currentStep ||
            currentStep.status !== "running" ||
            !currentTask
          ) {
            return;
          }
          completePlanCoordinatorStep({
            bot: currentBot,
            run: currentRec.run,
            coordStep: currentStep,
            task: currentTask,
            turnId: currentStep.turnId ?? turnId,
            nowMs: now(),
            emitEvents: shouldEmitAsyncEvents(currentRec.run.goal),
          });
        });
        return structuredClone(run);
      }
      completePlanCoordinatorStep({
        bot,
        run,
        coordStep,
        task,
        turnId,
        nowMs,
        emitEvents: true,
      });
      return structuredClone(run);
    },

    botRunList: async (
      botId: BotId,
      cursor?: BotRunCursor | null,
      limit?: number | null,
    ): Promise<BotRunPage> => {
      requireBot(botId);
      const cap = Math.max(
        1,
        Math.min(
          BOT_LIMITS.runListMaxLimit,
          limit ?? BOT_LIMITS.runListDefaultLimit,
        ),
      );
      const sorted = getRunsForBot(botId);
      const filtered = cursor
        ? sorted.filter(
            (run) =>
              run.createdAt < cursor.createdAt ||
              (run.createdAt === cursor.createdAt && run.id < cursor.id),
          )
        : sorted;
      const slice = filtered.slice(0, cap);
      const hasMore = filtered.length > cap;
      const last = slice[slice.length - 1];
      return {
        items: slice.map(buildRunSummary),
        ...(hasMore && last
          ? { nextCursor: { createdAt: last.createdAt, id: last.id } }
          : {}),
        hasMore,
      };
    },

    botRunGet: async (runId: BotRunId): Promise<BotRun> => {
      return structuredClone(requireRun(runId).run);
    },

    botPlanConfirm: async (input: BotPlanConfirmInput): Promise<BotRun> => {
      const rec = requireRun(input.runId);
      const run = rec.run;
      const bot = requireBot(run.botId);

      // Idempotent confirmation replay vs conflict (§4.4).
      const digest = canonicalConfirmDigest(input.items);
      if (run.plan?.confirmedDigest) {
        if (run.plan.confirmedDigest === digest) {
          return structuredClone(run);
        }
        throw makeBotError(
          "conflict",
          "idempotencyConflict",
          "该计划已确认，拒绝使用不同内容重复确认。",
        );
      }

      if (run.status !== "awaitingPlan" || !run.plan) {
        throw makeBotError(
          "conflict",
          "invalidStateTransition",
          `当前状态 '${run.status}' 不允许确认计划。`,
        );
      }
      if (input.expectedRevision !== run.revision) {
        throw makeBotError(
          "conflict",
          "revisionMismatch",
          `Run 版本已变更（期望 ${input.expectedRevision}，当前 ${run.revision}），请刷新计划后再确认。`,
        );
      }
      if (bot.archived) {
        throw makeBotError(
          "conflict",
          "botArchived",
          "Bot 已归档，禁止确认计划",
        );
      }
      if (!bot.enabled) {
        throw makeBotError(
          "conflict",
          "botDisabled",
          "Bot 已停用，禁止派发 Worker",
        );
      }
      const ws = ctx.workspaces.get(bot.workspaceId);
      if (bot.workspaceMissing || !ws) {
        bot.workspaceMissing = true;
        throw makeBotError(
          "conflict",
          "workspaceMissing",
          "绑定工作区已缺失，禁止确认计划。",
        );
      }
      const hostId = ws.sshHostId ?? null;
      if (hostId !== (bot.sshHostId ?? null)) {
        throw makeBotError(
          "conflict",
          "workspaceHostMismatch",
          "工作区主机发生变化，禁止确认计划。",
        );
      }
      const memory = getMemoryRecord(bot.id);
      if (run.profileRevision !== bot.revision) {
        throw makeBotError(
          "conflict",
          "revisionMismatch",
          "Bot 配置在规划后已被修改，请取消后重开委托。",
        );
      }
      if (run.memoryRevision !== memory.revision) {
        throw makeBotError(
          "conflict",
          "memoryConflict",
          "Bot 记忆在规划后已被修改，请取消后重开委托。",
        );
      }

      // Validate edited items against §4.4 & §6 rules.
      if (input.items.length === 0) {
        throw makeBotError(
          "conflict",
          "planEmpty",
          "确认的计划至少需要保留 1 项；如需放弃请调用取消。",
        );
      }
      if (
        input.items.length > bot.limits.maxWorkers ||
        input.items.length > BOT_LIMITS.maxWorkersLimit
      ) {
        throw makeBotError(
          "conflict",
          "planLimitExceeded",
          `计划项数量 ${input.items.length} 超出上限 ${bot.limits.maxWorkers}`,
        );
      }

      const existingIds = new Set(run.plan.items.map((item) => item.id));
      const seenIds = new Set<string>();
      const workersByKey = new Map(bot.workers.map((w) => [w.key, w]));
      const frozenItems: BotPlanItem[] = [];

      for (const rawItem of input.items) {
        const extraKeys = Object.keys(rawItem).filter(
          (k) =>
            k !== "id" && k !== "title" && k !== "targetKey" && k !== "prompt",
        );
        if (extraKeys.length > 0) {
          throw makeBotError(
            "conflict",
            "planParseFailed",
            `计划项包含非法未知字段：${extraKeys.join(", ")}`,
          );
        }
        if (seenIds.has(rawItem.id)) {
          throw makeBotError(
            "conflict",
            "planDuplicateItemId",
            `计划项 ID '${rawItem.id}' 重复`,
          );
        }
        seenIds.add(rawItem.id);
        if (!existingIds.has(rawItem.id)) {
          throw makeBotError(
            "conflict",
            "planUnknownItemId",
            `计划项 ID '${rawItem.id}' 不属于当前待确认计划（禁止新增项）`,
          );
        }

        const title = rawItem.title.trim();
        const prompt = rawItem.prompt.trim();
        const targetKey = rawItem.targetKey.trim();
        if (title.length === 0 || prompt.length === 0) {
          throw makeBotError(
            "conflict",
            "validationFailed",
            "计划项标题与提示词均不能为空",
          );
        }
        if (utf8ByteLength(title) > BOT_LIMITS.maxPlanItemTitleBytes) {
          throw makeBotError(
            "conflict",
            "byteLimitExceeded",
            `计划项标题超出 ${BOT_LIMITS.maxPlanItemTitleBytes} 字节上限`,
          );
        }
        if (utf8ByteLength(prompt) > BOT_LIMITS.maxPlanItemPromptBytes) {
          throw makeBotError(
            "conflict",
            "byteLimitExceeded",
            `计划项提示词超出 ${BOT_LIMITS.maxPlanItemPromptBytes} 字节上限`,
          );
        }
        if (containsSecretPattern(title) || containsSecretPattern(prompt)) {
          throw makeBotError(
            "conflict",
            "secretDetected",
            "计划项包含疑似密钥内容，已拒绝确认。",
          );
        }

        const resolved = workersByKey.get(targetKey);
        if (!resolved) {
          throw makeBotError(
            "conflict",
            "planUnauthorizedTarget",
            `目标 '${targetKey}' 不在当前 Bot 的 Worker 白名单内`,
          );
        }
        validateTargetAvailability(resolved, hostId);
        frozenItems.push({
          id: rawItem.id,
          title,
          targetKey,
          prompt,
          resolvedTarget: structuredClone(resolved),
        });
      }

      const nowMs = now();
      const billingDay = utcDayFromMs(nowMs);
      run.plan = {
        version: run.plan.version,
        items: frozenItems,
        confirmedDigest: digest,
        confirmedAt: nowMs,
      };
      run.status = "executing";
      run.revision += 1;
      run.updatedAt = nowMs;

      // Atomically reserve all workers and evaluate per-step launch quota & scenario behavior.
      const goal = run.goal;
      const dailyAtConfirm = computeDailyQuotaUsage(bot, nowMs);
      let stepsUsedSoFar = dailyAtConfirm.stepsUsed;
      let tokenBudgetBlockedReason: BotReasonCode | null = null;
      if (bot.limits.dailyTokens != null) {
        if (
          dailyAtConfirm.stepsUsed > 0 &&
          dailyAtConfirm.tokenCompleteness !== "complete"
        ) {
          tokenBudgetBlockedReason = "tokenUsageIncomplete";
        } else if (dailyAtConfirm.tokensUsed >= bot.limits.dailyTokens) {
          tokenBudgetBlockedReason = "dailyTokenLimitReached";
        }
      }

      const workerSteps: BotStep[] = frozenItems.map((item, idx) => ({
        id: ulid(),
        runId: run.id,
        kind: "worker",
        ordinal: idx + 1,
        planItemId: item.id,
        title: item.title,
        target: structuredClone(item.resolvedTarget),
        afterSeq: 0,
        status: "reserved",
        usageKnown: false,
        taskMissing: false,
        billingDay,
      }));
      run.steps.push(...workerSteps);

      for (let idx = 0; idx < workerSteps.length; idx += 1) {
        const step = workerSteps[idx];
        const planItem = frozenItems[idx];

        const forcedBudgetBlock =
          goal.includes("[mock:budget]") && idx === workerSteps.length - 1;
        if (
          forcedBudgetBlock ||
          stepsUsedSoFar + 1 > bot.limits.dailySteps ||
          tokenBudgetBlockedReason !== null
        ) {
          const reason: BotReasonCode =
            tokenBudgetBlockedReason ?? "dailyStepLimitReached";
          step.status = "blocked";
          step.reasonCode = reason;
          step.error =
            reason === "dailyTokenLimitReached"
              ? `已达当日 Token 阈值（${bot.limits.dailyTokens}），未启动该子任务。`
              : reason === "tokenUsageIncomplete"
                ? "存在未上报用量的已执行步骤且配置了 Token 阈值，未启动该子任务。"
                : `已达当日 UTC ${bot.limits.dailySteps} Step 上限，未启动该子任务。`;
          step.finishedAt = nowMs;
          continue;
        }

        stepsUsedSoFar += 1;
        step.startedAt = nowMs;
        step.status = "running";

        const { task, turnId } = createManagedTaskForStep({
          bot,
          run,
          step,
          promptText: planItem.prompt,
          initialStatus: "running",
          nowMs,
          emitEvents: true,
        });

        if (goal.includes("[mock:async-exec]")) {
          continue;
        }

        finalizeWorkerStep({
          run,
          step,
          idx,
          workerCount: workerSteps.length,
          task,
          turnId,
          nowMs,
          emitEvents: true,
        });
      }

      if (
        goal.includes("[mock:async-exec]") &&
        workerSteps.some((s) => s.status === "running")
      ) {
        scheduleAsyncTransition(run.id, "executing", () => {
          const currentRec = runs.get(run.id);
          if (currentRec?.run.status !== "executing") return;
          const currentWorkers = currentRec.run.steps.filter(
            (s) => s.kind === "worker",
          );
          const stepNow = now();
          const emit = shouldEmitAsyncEvents(currentRec.run.goal);
          for (let wIdx = 0; wIdx < currentWorkers.length; wIdx += 1) {
            const wStep = currentWorkers[wIdx];
            if (wStep.status !== "running") continue;
            const wTask = wStep.taskId
              ? ctx.tasks.get(wStep.taskId)
              : undefined;
            if (!wTask) continue;
            finalizeWorkerStep({
              run: currentRec.run,
              step: wStep,
              idx: wIdx,
              workerCount: currentWorkers.length,
              task: wTask,
              turnId: wStep.turnId ?? `turn-bot-${wStep.id}`,
              nowMs: stepNow,
              emitEvents: emit,
            });
          }
          settleRunIfAllWorkersFinished(currentRec.run, stepNow);
        });
        return structuredClone(run);
      }

      settleRunIfAllWorkersFinished(run, nowMs);
      return structuredClone(run);
    },

    botRunCancel: async (runId: BotRunId): Promise<BotRun> => {
      const rec = requireRun(runId);
      cancelRunInternal(rec.run, "userCancelled", now());
      return structuredClone(rec.run);
    },

    botStopAll: async (): Promise<BotStopReport> => {
      const nowMs = now();
      const items: BotStopItem[] = [];
      let requestedCount = 0;
      let unverifiedCount = 0;

      for (const rec of runs.values()) {
        if (!runOccupiesSlot(rec.run.status)) continue;
        const bot = bots.get(rec.run.botId);
        const { outcome, affectedTaskIds } = cancelRunInternal(
          rec.run,
          "userCancelled",
          nowMs,
        );
        if (outcome === "unverified") {
          unverifiedCount += 1;
        } else {
          requestedCount += 1;
        }
        items.push({
          botId: rec.run.botId,
          botName: bot?.name ?? rec.run.botId,
          runId: rec.run.id,
          outcome,
          status: rec.run.status,
          ...(rec.run.reasonCode ? { reasonCode: rec.run.reasonCode } : {}),
          ...(rec.run.error ? { message: rec.run.error } : {}),
          affectedTaskIds,
        });
      }

      return {
        requestedAt: nowMs,
        items,
        requestedCount,
        unverifiedCount,
      };
    },

    botRunAccept: async (input: BotRunAcceptInput): Promise<BotRun> => {
      const rec = requireRun(input.runId);
      const run = rec.run;
      if (input.expectedRevision !== run.revision) {
        throw makeBotError(
          "conflict",
          "revisionMismatch",
          `Run 版本已变更（期望 ${input.expectedRevision}，当前 ${run.revision}），请刷新后再验收。`,
        );
      }
      if (run.status !== "review") {
        throw makeBotError(
          "conflict",
          "invalidStateTransition",
          `仅待审阅（review）状态的委托允许显式验收，当前状态为 '${run.status}'。`,
        );
      }
      const nowMs = now();
      run.status = "accepted";
      run.acceptedAt = nowMs;
      run.revision += 1;
      run.updatedAt = nowMs;
      // Preserve run.result and verificationStatus unchanged (user acceptance != script verification).
      return structuredClone(run);
    },

    botRunReconcile: async (input: BotRunReconcileInput): Promise<BotRun> => {
      const rec = requireRun(input.runId);
      const run = rec.run;
      if (run.status !== "reconciling") {
        throw makeBotError(
          "conflict",
          "invalidStateTransition",
          `仅待核实（reconciling）状态的委托允许执行核实操作，当前状态为 '${run.status}'。`,
        );
      }
      if (input.expectedRevision !== run.revision) {
        throw makeBotError(
          "conflict",
          "revisionMismatch",
          `Run 版本已变更（期望 ${input.expectedRevision}，当前 ${run.revision}），请刷新后再执行核实操作。`,
        );
      }

      cancelAsyncTransition(run.id);
      const nowMs = now();

      if (input.action === "reprobe") {
        const canAutoSettle =
          run.goal.includes("[mock:reprobe-settled]") ||
          run.steps.every((step) => !stepIsActive(step.status));
        if (!canAutoSettle) {
          run.reasonCode = run.reasonCode ?? "stopUnverified";
          run.error =
            "已重新核实，仍无法证实远端或子进程已停止（执行槽保持占用）；请人工确认进程已退出后执行「确认已停止」以释放执行槽。";
          run.revision += 1;
          run.updatedAt = nowMs;
          return structuredClone(run);
        }
        settleReconcilingRun({ run, nowMs, manualConfirm: false });
        return structuredClone(run);
      }

      if (input.action === "confirmStopped") {
        settleReconcilingRun({ run, nowMs, manualConfirm: true });
        return structuredClone(run);
      }

      throw makeBotError(
        "conflict",
        "validationFailed",
        `不支持的核实动作：${String(input.action)}`,
      );
    },
  };

  function onApprovalResolved(
    taskId: TaskId,
    requestId: string,
    optionId: string,
  ): void {
    const ref = stepRefByTaskId.get(taskId);
    if (!ref) return;
    const rec = runs.get(ref.runId);
    const task = ctx.tasks.get(taskId);
    if (!rec || !task) return;
    const step = rec.run.steps.find((s) => s.id === ref.stepId);
    if (step?.status !== "waitingApproval") return;
    if (step.waitingRequestId && step.waitingRequestId !== requestId) return;

    const nowMs = now();
    const allowed =
      optionId === "allow" ||
      optionId === "allowOnce" ||
      optionId === "allowAlways";
    if (allowed) {
      finishManagedStepTurn({
        task,
        step,
        turnId: step.turnId ?? "turn-approved",
        replyText: `审批通过后，子任务「${step.title}」已完成全部核对。`,
        stopReason: "endTurn",
        usage: { input: 2150, output: 460, cached: 500, reasoning: 110 },
        usageKnown: true,
        stepStatus: "completed",
        nowMs,
        emitEvents: true,
      });
    } else {
      finishManagedStepTurn({
        task,
        step,
        turnId: step.turnId ?? "turn-denied",
        replyText: "用户拒绝了命令执行审批，步骤未能完成。",
        stopReason: "cancelled",
        usage: { input: 950, output: 60, cached: 120, reasoning: null },
        usageKnown: true,
        stepStatus: "cancelled",
        reasonCode: "userCancelled",
        errorText: "审批被拒绝，该步骤已中止。",
        nowMs,
        emitEvents: true,
      });
    }
    rec.run.updatedAt = nowMs;
    settleRunIfAllWorkersFinished(rec.run, nowMs);
  }

  function onQuestionResolved(
    taskId: TaskId,
    requestId: string,
    dismissed: boolean,
  ): void {
    const ref = stepRefByTaskId.get(taskId);
    if (!ref) return;
    const rec = runs.get(ref.runId);
    const task = ctx.tasks.get(taskId);
    if (!rec || !task) return;
    const step = rec.run.steps.find((s) => s.id === ref.stepId);
    if (step?.status !== "waitingQuestion") return;
    if (step.waitingRequestId && step.waitingRequestId !== requestId) return;

    const nowMs = now();
    if (!dismissed) {
      finishManagedStepTurn({
        task,
        step,
        turnId: step.turnId ?? "turn-answered",
        replyText: `已收到问卷回复，子任务「${step.title}」已按选定范围完成核对。`,
        stopReason: "endTurn",
        usage: { input: 1920, output: 390, cached: 380, reasoning: 75 },
        usageKnown: true,
        stepStatus: "completed",
        nowMs,
        emitEvents: true,
      });
    } else {
      finishManagedStepTurn({
        task,
        step,
        turnId: step.turnId ?? "turn-dismissed",
        replyText: "问卷已关闭，缺少必要确认信息，步骤记为未完成。",
        stopReason: "cancelled",
        usage: { input: 880, output: 50, cached: 100, reasoning: null },
        usageKnown: true,
        stepStatus: "incomplete",
        reasonCode: "userCancelled",
        errorText: "问卷被跳过，未生成完整核对结论。",
        nowMs,
        emitEvents: true,
      });
    }
    rec.run.updatedAt = nowMs;
    settleRunIfAllWorkersFinished(rec.run, nowMs);
  }

  function onTaskDeleted(taskId: TaskId): void {
    managedTaskIds.delete(taskId);
    const ref = stepRefByTaskId.get(taskId);
    if (!ref) return;
    const rec = runs.get(ref.runId);
    if (!rec) return;
    const step = rec.run.steps.find((s) => s.id === ref.stepId);
    if (!step) return;
    const nowMs = now();
    step.taskMissing = true;
    if (stepIsActive(step.status)) {
      step.status = "cancelled";
      step.reasonCode = "taskDeleted";
      step.error = "关联的 Braid 会话已被删除，步骤中止；历史记录保留。";
      step.waitingRequestId = undefined;
      step.finishedAt = nowMs;
      settleRunIfAllWorkersFinished(rec.run, nowMs);
    }
    if (rec.run.result) {
      for (const item of rec.run.result.items) {
        if (item.stepId === step.id) {
          item.taskMissing = true;
        }
      }
    }
    rec.run.updatedAt = nowMs;
  }

  function onWorkspaceRemoved(workspaceId: WorkspaceId): void {
    const nowMs = now();
    for (const bot of bots.values()) {
      if (bot.workspaceId !== workspaceId) continue;
      bot.workspaceMissing = true;
      bot.enabled = false;
      bot.updatedAt = nowMs;
      const activeRun = findActiveRunForBot(bot.id);
      if (activeRun) {
        cancelRunInternal(activeRun, "workspaceMissing", nowMs);
      }
    }
  }

  function getManagedTurnId(taskId: TaskId): TurnId | null {
    const ref = stepRefByTaskId.get(taskId);
    if (!ref) return null;
    const rec = runs.get(ref.runId);
    const step = rec?.run.steps.find((s) => s.id === ref.stepId);
    return step?.turnId ?? null;
  }

  return {
    api,
    reset: seedInitialState,
    advanceAsyncTransitions,
    pendingAsyncTransitionCount,
    getManagedTurnId,
    onApprovalResolved,
    onQuestionResolved,
    onTaskDeleted,
    onWorkspaceRemoved,
  };
}
