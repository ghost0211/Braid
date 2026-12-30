import type {
  AdoptComparisonInput,
  AdoptComparisonResult,
  AdvanceWorkflowStageInput,
  AgentQualityMetric,
  AgentQualityQuery,
  AgentQualityReport,
  AgentRecommendation,
  BotRunId,
  CategoryQualitySummary,
  CompareCandidateCheckStatus,
  CompareCandidateMetrics,
  CompareVerificationReport,
  Comparison,
  ComparisonId,
  ContentBlock,
  CreateComparisonInput,
  CreateScheduleInput,
  CreateTaskInput,
  CreateWorkflowRunInput,
  CustomWorkflowStageTemplate,
  CustomWorkflowTemplate,
  DiagnosticsDirTarget,
  DiagnosticsPaths,
  DiffStats,
  DiscardComparisonInput,
  Effort,
  ExternalSessionInfo,
  FileChangeKind,
  FileDiff,
  FileDiffSummary,
  FileReadResult,
  GitBranchList,
  GitDraftInput,
  GitDraftResult,
  GitStatus,
  HandoffSections,
  LocalMcpStatus,
  MergeStrategy,
  Notification,
  PendingApproval,
  PendingQuestion,
  PermissionOption,
  ProviderAuthInfo,
  ProviderConfig,
  ProviderEndpointProfile,
  ProviderEndpointSecretStatus,
  ProviderEnvEntry,
  ProviderId,
  ProviderInfo,
  ProviderInventory,
  ProviderUpdateInfo,
  QuestionAnswer,
  QuestionItem,
  RemoteGatewayConfig,
  RemoteGatewayDevice,
  RemoteGatewayStatus,
  RemoteSkinEntry,
  SaveCustomSkinInput,
  SaveCustomWorkflowTemplateInput,
  ScheduledTask,
  ScheduledTaskRun,
  Settings,
  SideQuestionInput,
  SideQuestionResult,
  SkinAssetData,
  SkinDetail,
  SkinManifest,
  SkinRegistryCatalog,
  SkinRegistrySource,
  SkinRegistrySourceError,
  SkinSettings,
  SkinSummary,
  SshHostConfig,
  StartIndependentReviewInput,
  Task,
  TaskCategoryTag,
  TaskCliResumeInfo,
  TaskEvent,
  TaskEventEnvelope,
  TaskEventsTailPage,
  TaskFilter,
  TaskId,
  TaskPatch,
  TaskTurnSummary,
  TerminalId,
  TurnId,
  UpdateSchedulePatch,
  VoiceConfig,
  VoiceProbeResult,
  VoiceTranscribeInput,
  VoiceTranscribeResult,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowStageSpec,
  WorkflowStageState,
  WorkflowStageStatus,
  Workspace,
  WorkspaceId,
  WorkspaceOpenTarget,
  WorkspacePatch,
  WorktreePruneResult,
} from "@braid/protocol-ts";
import { ulid } from "ulid";
import marketplaceMockCatalogRaw from "../../../../../marketplace/mock-catalog.json?raw";
import {
  computeSkinContrastWarnings,
  filterSafeTokens,
  normalizeSafeAssetPath,
  sanitizeAndRewriteCustomCss,
  sanitizeAndRewriteEffectsCss,
} from "../../features/skins/contrast";
import {
  buildSkinSummary,
  getBuiltinSkinDetail,
  getBuiltinSkinDetails,
  isBuiltinSkinId,
} from "../../features/skins/presets";
import {
  DEFAULT_SCENE_HTML_PATH,
  inspectSceneHtmlIssues,
  normalizeSafeSceneHtmlPath,
} from "../../features/skins/scene-sandbox";
import { createMockBotsModule, type MockBotsOptions } from "./mock/bots";
import {
  conditionMatches,
  type FixtureStep,
  getDiffFixture,
  loadScenarioSteps,
  resolveScenarioName,
} from "./mock/fixtures";
import { compactActivity, eventText, searchMockTasks } from "./mock/search";
import { createSeedState, type TaskDiffStore } from "./mock/seed";
import type { BraidApi, BraidError, Unsubscribe } from "./types";

/** Options for customizing a browser mock API instance (primarily in tests). */
export interface MockApiOptions {
  /** Playback speed multiplier (`> 0`). Defaults to `VITE_BRAID_MOCK_SPEED` or `1`. */
  speed?: number;
  /** Optional deterministic Bot mock configuration (clock, default seed, and async transition controls). */
  bots?: MockBotsOptions;
}

/** Extended browser mock API returned by {@link createMockApi} with deterministic test controls. */
export interface MockBraidApi extends BraidApi {
  /** Deterministically advances queued `[mock:async-*]` Bot transitions without waiting for timers. */
  advanceAsyncTransitions(runId?: BotRunId): number;
  /** Returns the number of queued `[mock:async-*]` Bot transitions awaiting execution. */
  pendingAsyncTransitionCount(): number;
  /** Resets in-memory Bot mock state and clears any pending async transition timers. */
  resetBots(): void;
}

interface MockMarketplaceSkin {
  entry: Omit<
    RemoteSkinEntry,
    "registryId" | "installedVersion" | "updateAvailable"
  >;
  manifest: SkinManifest;
  customCss?: string | null;
  effectsCss?: string | null;
  sceneHtml?: string | null;
  assets?: SkinAssetData[];
}

const MOCK_OFFICIAL_SKINS: readonly MockMarketplaceSkin[] = (
  JSON.parse(marketplaceMockCatalogRaw) as { skins: MockMarketplaceSkin[] }
).skins;

interface ActiveTurnControl {
  turnId: TurnId;
  cancelled: boolean;
  aborted: boolean;
  cancelWaiters: Set<() => void>;
  pendingPermissions: Map<string, (optionId: string) => void>;
  earlyPermissions: Map<string, string>;
  pendingQuestions: Map<
    string,
    (response: { answers: QuestionAnswer[]; dismissed: boolean }) => void
  >;
  earlyQuestions: Map<
    string,
    { answers: QuestionAnswer[]; dismissed: boolean }
  >;
}

interface MockTerminal {
  id: TerminalId;
  taskId: TaskId;
  cols: number;
  rows: number;
  onOutput: (output: string) => void;
  buffer: string;
  lastWasCarriageReturn: boolean;
  escapeState: number;
}

interface MockDebugWindow extends Window {
  api?: BraidApi;
}

const SETTINGS_STORAGE_KEY = "braid:mock:settings";
const PROVIDER_CONFIGS_STORAGE_KEY = "braid:provider-configs";
const SCRATCH_WORKSPACE_ID = "__scratch__";

function isScratchWorkspaceId(workspaceId: string | null | undefined): boolean {
  const trimmed = workspaceId?.trim() ?? "";
  return trimmed.length === 0 || trimmed === SCRATCH_WORKSPACE_ID;
}

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

function weekdayFromDays(days: number): number {
  return ((((days + 3) % 7) + 7) % 7) + 1;
}

function parseTimeOfDay(raw: string): [number, number] | null {
  const trimmed = raw.trim();
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(trimmed);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return [hour, minute];
}

function normalizeDaysOfWeek(
  days: readonly number[] | null | undefined,
): number[] {
  if (!days) return [];
  return [
    ...new Set(days.filter((d) => Number.isInteger(d) && d >= 1 && d <= 7)),
  ].sort((a, b) => a - b);
}

function deriveScheduleTitle(
  explicit: string | null | undefined,
  prompt: string,
): string {
  const trimmed = explicit?.trim();
  if (trimmed) return trimmed;
  for (const line of prompt.split(/\r?\n/)) {
    const collapsed = line.trim().replace(/\s+/g, " ");
    if (collapsed.length > 0) {
      return [...collapsed].slice(0, 40).join("");
    }
  }
  return "定时任务";
}

function computeMockNextRunAt(
  schedule: ScheduledTask,
  nowMs: number,
): number | null {
  if (!schedule.enabled) return null;
  const clampedOffset = Math.max(
    -840,
    Math.min(840, schedule.timezoneOffsetMinutes),
  );
  const offsetMs = clampedOffset * MS_PER_MINUTE;
  const localMs = nowMs + offsetMs;
  const localDay = Math.floor(localMs / MS_PER_DAY);
  const localMsOfDay = ((localMs % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY;
  const [hour, minute] = parseTimeOfDay(schedule.timeOfDay) ?? [9, 0];
  const targetMsOfDay = (hour * 60 + minute) * MS_PER_MINUTE;

  switch (schedule.repeatKind) {
    case "daily": {
      const day = targetMsOfDay > localMsOfDay ? localDay : localDay + 1;
      return day * MS_PER_DAY + targetMsOfDay - offsetMs;
    }
    case "weekdays": {
      let day = targetMsOfDay > localMsOfDay ? localDay : localDay + 1;
      while (weekdayFromDays(day) === 6 || weekdayFromDays(day) === 7) {
        day += 1;
      }
      return day * MS_PER_DAY + targetMsOfDay - offsetMs;
    }
    case "weekly": {
      const days = normalizeDaysOfWeek(schedule.daysOfWeek);
      if (days.length === 0) {
        const refDay =
          schedule.createdAt > 0
            ? Math.floor((schedule.createdAt + offsetMs) / MS_PER_DAY)
            : localDay;
        days.push(weekdayFromDays(refDay));
      }
      for (let delta = 0; delta <= 7; delta += 1) {
        const day = localDay + delta;
        if (days.includes(weekdayFromDays(day))) {
          const candidate = day * MS_PER_DAY + targetMsOfDay - offsetMs;
          if (candidate > nowMs) return candidate;
        }
      }
      return null;
    }
    case "hourly": {
      const localHourStart = Math.floor(localMs / MS_PER_HOUR) * MS_PER_HOUR;
      let candidateLocal = localHourStart + minute * MS_PER_MINUTE;
      if (candidateLocal <= localMs) {
        candidateLocal += MS_PER_HOUR;
      }
      return candidateLocal - offsetMs;
    }
    case "intervalMinutes": {
      const minutes = Math.max(5, schedule.intervalMinutes ?? 60);
      return nowMs + minutes * MS_PER_MINUTE;
    }
    case "once":
      return schedule.runAt !== null && schedule.runAt > nowMs
        ? schedule.runAt
        : null;
  }
}

function createInitialMockSchedules(nowMs: number): {
  schedules: ScheduledTask[];
  runsBySchedule: Map<string, ScheduledTaskRun[]>;
} {
  const tzOffset = -new Date().getTimezoneOffset();
  const s1: ScheduledTask = {
    id: "sched-daily-summary",
    title: "每日代码变更汇总",
    prompt:
      "梳理今天仓库内所有已提交与工作区改动，总结核心变更点、潜在风险与未补齐的测试，按模块输出简洁日报。",
    workspaceId: "ws-braid",
    provider: "agy",
    model: "gemini-4-neon",
    effort: "medium",
    approvalPolicy: "ask",
    repeatKind: "daily",
    timeOfDay: "18:30",
    daysOfWeek: [],
    intervalMinutes: null,
    runAt: null,
    timezoneOffsetMinutes: tzOffset,
    enabled: true,
    notifyMode: "important",
    newChatEachRun: true,
    lastTaskId: "task-idle-unread",
    lastRunAt: nowMs - 22 * MS_PER_HOUR,
    lastRunStatus: "succeeded",
    nextRunAt: null,
    createdAt: nowMs - 5 * MS_PER_DAY,
    updatedAt: nowMs - 22 * MS_PER_HOUR,
  };
  s1.nextRunAt = computeMockNextRunAt(s1, nowMs);

  const s2: ScheduledTask = {
    id: "sched-weekly-security",
    title: "依赖与安全检查",
    prompt:
      "检查项目 Cargo.toml 与 package.json 的过期依赖与高危漏洞公告，列出需要升级的包、破坏性风险与建议升级顺序。",
    workspaceId: "ws-erow-api",
    provider: "codex",
    model: null,
    effort: null,
    approvalPolicy: "autoEdit",
    repeatKind: "weekly",
    timeOfDay: "10:00",
    daysOfWeek: [1],
    intervalMinutes: null,
    runAt: null,
    timezoneOffsetMinutes: tzOffset,
    enabled: false,
    notifyMode: "important",
    newChatEachRun: false,
    lastTaskId: null,
    lastRunAt: nowMs - 7 * MS_PER_DAY,
    lastRunStatus: "failed",
    nextRunAt: null,
    createdAt: nowMs - 14 * MS_PER_DAY,
    updatedAt: nowMs - 2 * MS_PER_DAY,
  };

  const runsBySchedule = new Map<string, ScheduledTaskRun[]>([
    [
      s1.id,
      [
        {
          id: "run-seed-1",
          scheduleId: s1.id,
          taskId: "task-idle-unread",
          triggeredBy: "schedule",
          status: "succeeded",
          error: null,
          startedAt: nowMs - 22 * MS_PER_HOUR,
          finishedAt: nowMs - 22 * MS_PER_HOUR + 18_000,
        },
        {
          id: "run-seed-0",
          scheduleId: s1.id,
          taskId: "task-idle-unread",
          triggeredBy: "manual",
          status: "succeeded",
          error: null,
          startedAt: nowMs - 46 * MS_PER_HOUR,
          finishedAt: nowMs - 46 * MS_PER_HOUR + 14_000,
        },
      ],
    ],
    [
      s2.id,
      [
        {
          id: "run-seed-2",
          scheduleId: s2.id,
          taskId: null,
          triggeredBy: "schedule",
          status: "failed",
          error: "Provider 'codex' 当前未响应，请检查网络代理配置后重试。",
          startedAt: nowMs - 7 * MS_PER_DAY,
          finishedAt: nowMs - 7 * MS_PER_DAY + 4_200,
        },
      ],
    ],
  ]);

  return { schedules: [s1, s2], runsBySchedule };
}

const MOCK_DIAGNOSTICS_PATHS: DiagnosticsPaths = {
  dataDir: "C:\\Users\\demo\\AppData\\Roaming\\Braid",
  logsDir: "C:\\Users\\demo\\AppData\\Roaming\\Braid\\logs",
  rawLogsDir: "C:\\Users\\demo\\AppData\\Roaming\\Braid\\logs\\raw",
};

function defaultProviderConfig(): ProviderConfig {
  return {
    processMode: "shared",
    executable: null,
    extraArgs: [],
    env: [],
    enabled: true,
    disabledModels: [],
  };
}

function sanitizeProviderConfig(raw: unknown): ProviderConfig {
  if (!raw || typeof raw !== "object") {
    return defaultProviderConfig();
  }
  const record = raw as Record<string, unknown>;
  const processMode = record.processMode === "perTask" ? "perTask" : "shared";
  const executable =
    typeof record.executable === "string" && record.executable.trim().length > 0
      ? record.executable.trim()
      : null;
  const extraArgs = Array.isArray(record.extraArgs)
    ? record.extraArgs
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
  const env = Array.isArray(record.env)
    ? record.env
        .filter(
          (item): item is ProviderEnvEntry =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof (item as ProviderEnvEntry).key === "string" &&
            typeof (item as ProviderEnvEntry).value === "string",
        )
        .map((item) => ({ key: item.key.trim(), value: item.value }))
        .filter((item) => item.key.length > 0)
    : [];
  const seenDisabled = new Set<string>();
  const disabledModels: string[] = [];
  if (Array.isArray(record.disabledModels)) {
    for (const item of record.disabledModels) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (trimmed.length === 0 || seenDisabled.has(trimmed)) continue;
      seenDisabled.add(trimmed);
      disabledModels.push(trimmed);
    }
  }
  const endpoints: ProviderEndpointProfile[] = [];
  const seenEndpoints = new Set<string>();
  if (Array.isArray(record.endpoints)) {
    for (const item of record.endpoints) {
      if (!item || typeof item !== "object") continue;
      const ep = item as Record<string, unknown>;
      const id = typeof ep.id === "string" ? ep.id.trim() : "";
      const baseUrl =
        typeof ep.baseUrl === "string"
          ? ep.baseUrl.trim().replace(/\/+$/, "")
          : "";
      if (!id || !baseUrl || seenEndpoints.has(id)) continue;
      seenEndpoints.add(id);
      const models = Array.isArray(ep.models)
        ? ep.models
            .filter((m): m is string => typeof m === "string")
            .map((m) => m.trim())
            .filter(Boolean)
        : [];
      const mapping =
        ep.modelMapping && typeof ep.modelMapping === "object"
          ? (ep.modelMapping as Record<string, unknown>)
          : null;
      endpoints.push({
        id,
        name:
          typeof ep.name === "string" && ep.name.trim().length > 0
            ? ep.name.trim()
            : id,
        preset:
          typeof ep.preset === "string" && ep.preset.trim().length > 0
            ? ep.preset.trim()
            : null,
        baseUrl,
        keySource:
          ep.keySource === "envVar" || ep.keySource === "none"
            ? ep.keySource
            : "keychain",
        envVarName:
          typeof ep.envVarName === "string" && ep.envVarName.trim().length > 0
            ? ep.envVarName.trim()
            : null,
        authHeader: ep.authHeader === "apiKey" ? "apiKey" : "authToken",
        wireApi: "responses",
        defaultModel:
          typeof ep.defaultModel === "string" &&
          ep.defaultModel.trim().length > 0
            ? ep.defaultModel.trim()
            : null,
        models,
        modelMapping: mapping
          ? {
              sonnet:
                typeof mapping.sonnet === "string" &&
                mapping.sonnet.trim().length > 0
                  ? mapping.sonnet.trim()
                  : null,
              opus:
                typeof mapping.opus === "string" &&
                mapping.opus.trim().length > 0
                  ? mapping.opus.trim()
                  : null,
              haiku:
                typeof mapping.haiku === "string" &&
                mapping.haiku.trim().length > 0
                  ? mapping.haiku.trim()
                  : null,
            }
          : null,
        disableNonessentialTraffic: ep.disableNonessentialTraffic !== false,
      });
    }
  }
  const activeEndpointId =
    typeof record.activeEndpointId === "string" &&
    seenEndpoints.has(record.activeEndpointId.trim())
      ? record.activeEndpointId.trim()
      : null;
  return {
    processMode,
    executable,
    extraArgs,
    env,
    enabled: record.enabled !== false,
    disabledModels,
    ...(activeEndpointId ? { activeEndpointId } : {}),
    ...(endpoints.length > 0 ? { endpoints } : {}),
  };
}

function loadPersistedProviderConfigs(): Map<ProviderId, ProviderConfig> {
  const result = new Map<ProviderId, ProviderConfig>();
  if (import.meta.env?.MODE !== "mock" || typeof localStorage === "undefined") {
    return result;
  }
  try {
    const raw = localStorage.getItem(PROVIDER_CONFIGS_STORAGE_KEY);
    if (!raw) {
      return result;
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return result;
    }
    for (const [id, value] of Object.entries(parsed)) {
      result.set(id, sanitizeProviderConfig(value));
    }
  } catch {
    // Ignore corrupt localStorage entries in browser mock mode.
  }
  return result;
}

function savePersistedProviderConfigs(
  configs: Map<ProviderId, ProviderConfig>,
): void {
  if (import.meta.env?.MODE !== "mock" || typeof localStorage === "undefined") {
    return;
  }
  try {
    localStorage.setItem(
      PROVIDER_CONFIGS_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(configs.entries())),
    );
  } catch {
    // Ignore quota / privacy storage errors in browser mock mode.
  }
}

function makeError(code: string, message: string): BraidError {
  return { code, message };
}

function sanitizeSpeed(speed: number | undefined): number {
  if (typeof speed === "number" && Number.isFinite(speed) && speed > 0) {
    return speed;
  }
  const envVal = Number(import.meta.env?.VITE_BRAID_MOCK_SPEED);
  if (Number.isFinite(envVal) && envVal > 0) {
    return envVal;
  }
  return 1;
}

function isSensitiveGitDraftPath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  if (
    segments.some((segment) =>
      [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".git"].includes(segment),
    )
  ) {
    return true;
  }
  if (
    segments.some(
      (segment) =>
        segment.startsWith(".env") ||
        segment.includes("secret") ||
        segment.includes("credential") ||
        /^id_(rsa|ed25519|ecdsa|dsa)/.test(segment),
    )
  ) {
    return true;
  }
  const leaf = segments[segments.length - 1] ?? "";
  return /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|ovpn)$/.test(leaf);
}

function mockDraftFileCategory(
  path: string,
): "docs" | "test" | "style" | "chore" | "source" {
  const lower = path.replaceAll("\\", "/").toLowerCase();
  const leaf = lower.split("/").filter(Boolean).pop() ?? "";
  if (
    lower.startsWith("tests/") ||
    lower.startsWith("test/") ||
    lower.includes("/tests/") ||
    lower.includes("/test/") ||
    lower.includes("/__tests__/") ||
    leaf.includes(".test.") ||
    leaf.includes(".spec.") ||
    leaf.startsWith("test_") ||
    leaf.endsWith("_test.rs")
  ) {
    return "test";
  }
  const ext = leaf.includes(".") ? leaf.split(".").pop() : "";
  if (
    lower.startsWith("docs/") ||
    lower.startsWith("doc/") ||
    lower.includes("/docs/") ||
    ["md", "mdx", "rst", "adoc", "txt"].includes(ext ?? "") ||
    /^(readme|license|changelog|contributing)(\.|$)/.test(leaf)
  ) {
    return "docs";
  }
  if (["css", "scss", "less", "sass", "styl"].includes(ext ?? "")) {
    return "style";
  }
  if (
    lower.startsWith(".github/") ||
    lower.includes("/.github/") ||
    [
      "package.json",
      "pnpm-lock.yaml",
      "package-lock.json",
      "yarn.lock",
      "cargo.toml",
      "cargo.lock",
      "biome.json",
      "tsconfig.json",
      "tauri.conf.json",
      ".gitignore",
      ".editorconfig",
      "dockerfile",
      "makefile",
    ].includes(leaf) ||
    leaf.startsWith("tsconfig.") ||
    leaf.startsWith("vite.config.") ||
    ["yaml", "yml", "toml", "lock"].includes(ext ?? "")
  ) {
    return "chore";
  }
  return "source";
}

function inferMockGitDraftPrefix(
  files: readonly FileDiffSummary[],
  deletionsDominant: boolean,
): string {
  if (files.length === 0) return "chore";
  const categories = files.map((item) => mockDraftFileCategory(item.path));
  if (categories.every((category) => category === "docs")) return "docs";
  if (categories.every((category) => category === "test")) return "test";
  if (categories.every((category) => category === "style")) return "style";
  if (categories.every((category) => category === "chore")) return "chore";
  if (
    files.some(
      (item, index) =>
        item.change === "added" && categories[index] === "source",
    )
  ) {
    return "feat";
  }
  return deletionsDominant ? "fix" : "feat";
}

function extractWorkspaceName(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (trimmed.length === 0) {
    return "workspace";
  }
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

function isUnsafeRelativePath(path: string): boolean {
  if (path.trim().length === 0 || path.includes("\0")) {
    return true;
  }
  if (
    /^[a-zA-Z]:[\\/]/.test(path) ||
    path.startsWith("/") ||
    path.startsWith("\\")
  ) {
    return true;
  }
  const segments = path.split(/[\\/]/);
  return segments.some((segment) => segment === "..");
}

function countDiffLines(unified: string | null): {
  additions: number;
  deletions: number;
} {
  if (!unified) {
    return { additions: 0, deletions: 0 };
  }
  let additions = 0;
  let deletions = 0;
  for (const line of unified.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) {
      continue;
    }
    if (line.startsWith("+")) {
      additions += 1;
    } else if (line.startsWith("-")) {
      deletions += 1;
    }
  }
  return { additions, deletions };
}

function computeDiffStats(summaries: FileDiffSummary[]): DiffStats {
  let additions = 0;
  let deletions = 0;
  for (const item of summaries) {
    additions += item.additions;
    deletions += item.deletions;
  }
  return { files: summaries.length, additions, deletions };
}

const MOCK_SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAKAAAABkCAYAAAABtjuPAAABU0lEQVR42u3csQ1AUBCAYWMoVCLRqESvMYBJTGINQxhM/UwgFF4eL1/xD3CXr70r6rYPUqoKSxCAAlACUABKAApACUABKAEoACUABaAEoACUXgFYVk2QUgWgABSAEoACUAJQAErfBNgN0y+6m2NZgyIEIIAAAggggAACCCCAAAIIIIAAAggggAACCCCAAAIIIICwAAgggAAKQAABBFAAAggggAIQQAABFIAxAcpREoACUAACCCCAAhBAAAEUgAACmD/AcZ+z7mruY4sbgAACCCCAAAIIIIAAAggggAACCCCAAAIIIIAAAggggAACCCCAAAIIIIAAAggggAACCCCAAAIIIIAAAggggAACCCCAAAIIIIAAAggggAACCCCAAAIIIIAAAggggAACCCCAAAIIIIAAAggggAACGAeglPRJuQSgAJQAFIASgAJQAlAASgAKQOlJJ+kPS/qmIaLbAAAAAElFTkSuQmCC";

const MOCK_SAMPLE_SVG_TEXT = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="240" viewBox="0 0 480 240">
  <rect width="480" height="240" rx="12" fill="#161920"/>
  <rect x="20" y="20" width="130" height="64" rx="8" fill="#212530" stroke="#6e8cff" stroke-width="1.5"/>
  <text x="85" y="48" text-anchor="middle" fill="#eceef1" font-family="sans-serif" font-size="13" font-weight="600">diffTask()</text>
  <text x="85" y="68" text-anchor="middle" fill="#9ba3b0" font-family="sans-serif" font-size="11">Added / Modified</text>
  <rect x="20" y="106" width="130" height="64" rx="8" fill="#212530" stroke="#3fb950" stroke-width="1.5"/>
  <text x="85" y="134" text-anchor="middle" fill="#eceef1" font-family="sans-serif" font-size="13" font-weight="600">Transcript</text>
  <text x="85" y="154" text-anchor="middle" fill="#9ba3b0" font-family="sans-serif" font-size="11">Links / Tools / Images</text>
  <path d="M150 52 L205 110 M150 138 L205 110" stroke="#6d7583" stroke-width="1.5" fill="none"/>
  <rect x="205" y="74" width="120" height="72" rx="8" fill="#262c3a" stroke="#6e8cff" stroke-width="1.5"/>
  <text x="265" y="106" text-anchor="middle" fill="#eceef1" font-family="sans-serif" font-size="13" font-weight="600">Artifacts</text>
  <text x="265" y="126" text-anchor="middle" fill="#9ba3b0" font-family="sans-serif" font-size="11">Dedup &amp; Filter</text>
  <path d="M325 110 L360 110" stroke="#6d7583" stroke-width="1.5" fill="none"/>
  <rect x="360" y="52" width="100" height="50" rx="8" fill="#212530" stroke="#373d48"/>
  <text x="410" y="81" text-anchor="middle" fill="#eceef1" font-family="sans-serif" font-size="12">Markdown</text>
  <rect x="360" y="118" width="100" height="50" rx="8" fill="#212530" stroke="#373d48"/>
  <text x="410" y="147" text-anchor="middle" fill="#eceef1" font-family="sans-serif" font-size="12">Image Zoom</text>
  <text x="240" y="214" text-anchor="middle" fill="#6d7583" font-family="monospace" font-size="11">Braid WP-43 Artifacts Preview Pipeline</text>
</svg>`;

function encodeAsciiBase64(text: string): string {
  if (typeof btoa === "function") {
    return btoa(text);
  }
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes = new TextEncoder().encode(text);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (a << 16) | (b << 8) | c;
    out += alphabet[(n >> 18) & 63];
    out += alphabet[(n >> 12) & 63];
    out += i + 1 < bytes.length ? alphabet[(n >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? alphabet[n & 63] : "=";
  }
  return out;
}

function getMockImageSample(normalizedPath: string): FileReadResult | null {
  switch (normalizedPath) {
    case "assets/preview.png":
    case "docs/handoff/assets/wp43-preview.png":
      return {
        binary: true,
        size: 396,
        dataBase64: MOCK_SAMPLE_PNG_BASE64,
        mimeType: "image/png",
      };
    case "assets/diagram.svg":
    case "docs/handoff/assets/wp43-architecture.svg":
      return {
        text: MOCK_SAMPLE_SVG_TEXT,
        binary: false,
        size: MOCK_SAMPLE_SVG_TEXT.length,
        dataBase64: encodeAsciiBase64(MOCK_SAMPLE_SVG_TEXT),
        mimeType: "image/svg+xml",
      };
    case "assets/oversized-4k.png":
      return {
        binary: true,
        size: 12 * 1024 * 1024,
      };
    default:
      return null;
  }
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isValidWorktreeRoot(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return false;
  }
  const isAbsolute =
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("/");
  if (!isAbsolute) {
    return false;
  }
  return !trimmed.split(/[\\/]/).includes("..");
}

function fallbackEventDiffs(
  envelopes: readonly TaskEventEnvelope[],
  turnId?: string,
): { summaries: FileDiffSummary[]; files: Record<string, FileDiff> } {
  const order: string[] = [];
  const records = new Map<
    string,
    { path: string; change: FileChangeKind; unified: string | null }
  >();
  for (const env of envelopes) {
    if (turnId && env.turnId !== turnId) continue;
    if (env.event.type !== "fileChanged") continue;
    const normPath = normalizePath(env.event.path);
    if (!normPath) continue;
    const nonEmptyDiff =
      env.event.unifiedDiff && env.event.unifiedDiff.trim().length > 0
        ? env.event.unifiedDiff
        : null;
    const existing = records.get(normPath);
    if (existing) {
      existing.change = env.event.change;
      if (nonEmptyDiff) existing.unified = nonEmptyDiff;
    } else {
      order.push(normPath);
      records.set(normPath, {
        path: normPath,
        change: env.event.change,
        unified: nonEmptyDiff,
      });
    }
  }
  const summaries: FileDiffSummary[] = [];
  const files: Record<string, FileDiff> = {};
  for (const key of order) {
    const rec = records.get(key);
    if (!rec) continue;
    const counts = countDiffLines(rec.unified);
    summaries.push({
      path: rec.path,
      change: rec.change,
      additions: counts.additions,
      deletions: counts.deletions,
      binary: false,
    });
    files[rec.path] = {
      path: rec.path,
      oldText: null,
      newText: null,
      unified: rec.unified ?? "",
      binary: false,
    };
  }
  return { summaries, files };
}

function loadPersistedSettings(fallback: Settings): Settings {
  if (import.meta.env?.MODE !== "mock" || typeof localStorage === "undefined") {
    return fallback;
  }
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) {
      return fallback;
    }
    return { ...fallback, ...(JSON.parse(raw) as Partial<Settings>) };
  } catch {
    return fallback;
  }
}

function savePersistedSettings(settings: Settings): void {
  if (import.meta.env?.MODE !== "mock" || typeof localStorage === "undefined") {
    return;
  }
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore quota / privacy storage errors in browser mock mode.
  }
}

function rewriteFixtureEvent(
  event: TaskEvent,
  turnId: TurnId,
  turnNumber: number,
  callerContent: ContentBlock[],
  priorItemIds: Set<string>,
  itemIdMap: Map<string, string>,
  emittedItemIds: Set<string>,
): TaskEvent {
  const mapItemId = (rawId: string): string => {
    const existing = itemIdMap.get(rawId);
    if (existing !== undefined) {
      return existing;
    }
    const mapped = priorItemIds.has(rawId) ? `${rawId}-t${turnNumber}` : rawId;
    itemIdMap.set(rawId, mapped);
    emittedItemIds.add(mapped);
    return mapped;
  };

  switch (event.type) {
    case "turnStarted":
      return {
        type: "turnStarted",
        turnId,
        content:
          callerContent.length > 0
            ? structuredClone(callerContent)
            : structuredClone(event.content),
      };
    case "turnCompleted":
      return {
        ...structuredClone(event),
        turnId,
      };
    case "messageDelta":
      return {
        type: "messageDelta",
        itemId: mapItemId(event.itemId),
        text: event.text,
      };
    case "messageDone":
      return {
        type: "messageDone",
        itemId: mapItemId(event.itemId),
      };
    case "reasoningDelta":
      return {
        type: "reasoningDelta",
        itemId: mapItemId(event.itemId),
        text: event.text,
      };
    case "reasoningDone":
      return {
        type: "reasoningDone",
        itemId: mapItemId(event.itemId),
        durationMs: event.durationMs,
      };
    case "toolCallStarted":
      return {
        ...structuredClone(event),
        itemId: mapItemId(event.itemId),
      };
    case "toolCallUpdated":
      return {
        ...structuredClone(event),
        itemId: mapItemId(event.itemId),
      };
    case "fileChanged":
      return {
        ...structuredClone(event),
        itemId: mapItemId(event.itemId),
      };
    case "permissionRequested":
      return {
        ...structuredClone(event),
        itemId: event.itemId === null ? null : mapItemId(event.itemId),
      };
    case "questionRequested":
      return {
        ...structuredClone(event),
        itemId: event.itemId === null ? null : mapItemId(event.itemId),
      };
    default:
      return structuredClone(event);
  }
}

/** Creates an in-memory fixture-backed mock implementing the full {@link BraidApi}. */
export function createMockApi(options?: MockApiOptions): MockBraidApi {
  const speed = sanitizeSpeed(options?.speed);
  const seed = createSeedState();

  const remoteOpenCodeTemplate: ProviderInfo = {
    id: "opencode",
    displayName: "OpenCode",
    status: "ready",
    version: "2.4.5",
    executable: "opencode",
    capabilities: {
      loadSession: true,
      setModel: true,
      setMode: true,
      images: true,
      slashCommands: true,
      plan: true,
      usage: false,
    },
    statusDetail: null,
  };
  seed.modelsByProvider.opencode ??= [
    {
      id: "opencode/big-pickle",
      displayName: "OpenCode / Big Pickle",
      efforts: ["low", "high", "max"],
      isDefault: true,
    },
    {
      id: "opencode/deepseek-v4.1-flash-free",
      displayName: "OpenCode / DeepSeek V4.1 Flash",
      efforts: ["low", "high", "max"],
      isDefault: false,
    },
    {
      id: "opencode/flint-40b-free",
      displayName: "OpenCode / Flint 40B Free",
      efforts: [],
      isDefault: false,
    },
  ];
  seed.modesByProvider.opencode ??= [
    {
      id: "build",
      displayName: "Build",
      description: "Full coding toolset for editing and running commands.",
    },
    {
      id: "plan",
      displayName: "Plan",
      description: "Read-only exploration and planning mode.",
    },
  ];
  seed.commandsByProvider.opencode ??= [
    {
      name: "review",
      description: "检查当前代码改动",
      inputHint: null,
    },
    {
      name: "compact",
      description: "压缩当前会话上下文",
      inputHint: null,
    },
  ];
  seed.usageByProvider.opencode ??= null;

  const remotePiTemplate: ProviderInfo = {
    id: "pi",
    displayName: "Pi",
    status: "ready",
    version: "1.8.0",
    executable: "pi",
    capabilities: {
      loadSession: true,
      setModel: true,
      setMode: true,
      images: true,
      slashCommands: true,
      plan: true,
      usage: false,
    },
    statusDetail: null,
  };
  seed.modelsByProvider.pi ??= [
    {
      id: "agy-router/codex/gpt-6-luna",
      displayName: "GPT-6 Luna",
      efforts: ["low", "medium", "high", "xHigh", "max"],
      isDefault: true,
    },
    {
      id: "anthropic/claude-sonnet-4",
      displayName: "Claude Sonnet 4",
      efforts: ["low", "medium", "high"],
      isDefault: false,
    },
    {
      id: "local/llama-fast",
      displayName: "Llama Fast",
      efforts: [],
      isDefault: false,
    },
  ];
  seed.modesByProvider.pi ??= [
    {
      id: "default",
      displayName: "Default",
      description: "Full coding toolset (read, bash, edit, write).",
    },
    {
      id: "read-only",
      displayName: "Read-only",
      description: "Read-only inspection tools (read, grep, find, ls).",
    },
  ];
  seed.commandsByProvider.pi ??= [
    {
      name: "compact",
      description: "压缩当前会话上下文",
      inputHint: null,
    },
    {
      name: "plan",
      description: "先规划方案再执行",
      inputHint: "[任务描述]",
    },
  ];
  seed.usageByProvider.pi ??= null;

  const seedProviders = new Map<ProviderId, ProviderInfo>(
    seed.providers.map((provider) => [provider.id, structuredClone(provider)]),
  );
  const providers = new Map<ProviderId, ProviderInfo>(
    seed.providers.map((provider) => [provider.id, structuredClone(provider)]),
  );
  const sshHosts = new Map<string, SshHostConfig>();
  const remoteDirsByHost = new Map<string, Set<string>>();
  const workspaces = new Map<WorkspaceId, Workspace>(
    seed.workspaces.map((ws) => [ws.id, ws]),
  );
  const scratchWorkspace: Workspace = {
    id: SCRATCH_WORKSPACE_ID,
    name: "自由会话",
    path: `${MOCK_DIAGNOSTICS_PATHS.dataDir}\\scratch`,
    isGit: false,
    defaultProvider: null,
    pinned: false,
    archived: false,
    createdAt: 0,
  };
  const workspaceFiles = new Map<string, string[]>(
    Object.entries(seed.workspaceFiles),
  );
  const workspaceBranches = new Map<WorkspaceId, GitBranchList>(
    Object.entries(seed.workspaceBranches).map(([wsId, info]) => [
      wsId,
      structuredClone(info),
    ]),
  );
  const fileContents = new Map(Object.entries(seed.fileContents));
  const tasks = new Map<TaskId, Task>(
    seed.tasks.map((task) => [task.id, task]),
  );
  const eventsByTask = new Map<TaskId, TaskEventEnvelope[]>(
    Object.entries(seed.eventsByTask),
  );
  for (const task of tasks.values()) {
    const history = eventsByTask.get(task.id) ?? [];
    task.lastActivity = history.reduce<string | undefined>(
      (activity, { event }) => compactActivity(eventText(event)) ?? activity,
      undefined,
    );
  }
  const diffsByTask = new Map<TaskId, TaskDiffStore>(
    Object.entries(seed.diffsByTask),
  );
  const pendingApprovals = new Map<string, PendingApproval>(
    seed.pendingApprovals.map((item) => [
      `${item.taskId}:${item.requestId}`,
      item,
    ]),
  );
  const pendingQuestions = new Map<string, PendingQuestion>(
    seed.pendingQuestions.map((item) => [
      `${item.taskId}:${item.requestId}`,
      structuredClone(item),
    ]),
  );
  const rotationByTask = new Map<TaskId, number>();
  const turnCountByTask = new Map<TaskId, number>();
  const usedItemIdsByTask = new Map<TaskId, Set<string>>();
  const activeTurns = new Map<TaskId, ActiveTurnControl>();
  const terminals = new Map<TerminalId, MockTerminal>();
  const providerConfigs = loadPersistedProviderConfigs();
  const installedVersions = new Map<ProviderId, string>();
  const updatingProviders = new Set<ProviderId>();
  const authTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const endpointSecrets = new Map<string, string>();
  let authSeq = 0;

  function activeMockEndpoint(
    providerId: string,
  ): ProviderEndpointProfile | null {
    const cfg = providerConfigs.get(providerId);
    if (!cfg?.activeEndpointId || !cfg.endpoints?.length) return null;
    return cfg.endpoints.find((ep) => ep.id === cfg.activeEndpointId) ?? null;
  }

  function mockAuthSourceFor(providerId: string): string | null {
    const provider = providers.get(providerId);
    if (provider?.status !== "ready") return null;
    const activeEp = activeMockEndpoint(providerId);
    if (activeEp) return `第三方网关 · ${activeEp.name}`;
    const kind = providerKind(providerId);
    if (kind === "codex") return "ChatGPT · Plus";
    if (kind === "claude") {
      const cfg = providerConfigs.get(providerId);
      const hasBase = cfg?.env.some(
        (e) =>
          e.key.toUpperCase() === "ANTHROPIC_BASE_URL" &&
          e.value.trim().length > 0,
      );
      if (hasBase) return "第三方兼容网关";
      return "Claude 订阅";
    }
    if (kind === "agy") return "Antigravity 账号";
    if (kind === "mock") return "Mock 会话";
    return null;
  }

  function mockBuildAuthInfo(providerId: string): ProviderAuthInfo {
    const remote = parseRemoteProviderId(providerId);
    const isRemote = remote !== null;
    const kind = providerKind(providerId);
    const host = remote ? sshHosts.get(remote.hostId) : undefined;
    const isCustom =
      providerId.startsWith("acp:") || remote?.isCustomAcp === true;
    if (isCustom) {
      return {
        providerId,
        supportsLogin: false,
        supportsLogout: false,
        loginMode: "unsupported",
        isRemote,
        loginCommand: "",
        logoutCommand: null,
        authSource: null,
        requiresTarget: false,
        targetSuggestions: [],
      };
    }
    const sshPrefix = host
      ? `ssh -t${host.port ? ` -p ${host.port}` : ""} ${host.user ? `${host.user}@` : ""}${host.host} `
      : isRemote
        ? "ssh -t <host> "
        : "";
    const loginInner =
      kind === "codex"
        ? isRemote
          ? "codex login --device-auth"
          : "codex login"
        : kind === "claude"
          ? "claude auth login"
          : kind === "agy"
            ? isRemote
              ? "agy login --no-browser"
              : "agy login"
            : kind === "opencode"
              ? "opencode auth login"
              : kind === "pi"
                ? isRemote
                  ? "pi auth login <provider> --no-browser"
                  : "pi auth login <provider>"
                : kind === "kimi"
                  ? "kimi"
                  : kind === "minimax"
                    ? "mcode login"
                    : "mock";
    const logoutInner =
      kind === "codex"
        ? "codex logout"
        : kind === "claude"
          ? "claude auth logout"
          : kind === "agy"
            ? "agy logout"
            : kind === "opencode"
              ? "opencode auth logout"
              : kind === "pi"
                ? "pi auth logout <provider>"
                : kind === "mock"
                  ? "mock logout"
                  : null;
    return {
      providerId,
      supportsLogin: true,
      supportsLogout: logoutInner !== null,
      loginMode: kind === "codex" || kind === "mock" ? "native" : "terminal",
      isRemote,
      loginCommand: `${sshPrefix}${loginInner}`,
      logoutCommand: logoutInner ? `${sshPrefix}${logoutInner}` : null,
      authSource: mockAuthSourceFor(providerId),
      requiresTarget: kind === "pi",
      targetSuggestions:
        kind === "pi"
          ? [
              "anthropic",
              "openai",
              "google",
              "deepseek",
              "openrouter",
              "github-copilot",
            ]
          : [],
    };
  }
  let settings = loadPersistedSettings({
    ...seed.settings,
    theme: "system",
    maxConcurrentTasks: 0,
  });
  const initialSchedules = createInitialMockSchedules(Date.now());
  const schedules = new Map<string, ScheduledTask>(
    initialSchedules.schedules.map((item) => [item.id, item]),
  );
  const scheduleRuns = initialSchedules.runsBySchedule;
  const comparisons = new Map<ComparisonId, Comparison>(
    seed.comparisons.map((item) => [item.id, structuredClone(item)]),
  );
  interface MockCompareCheckCache {
    checkStatus: CompareCandidateCheckStatus;
    checkExitCode: number | null;
    checkDurationMs: number | null;
    checkCommand: string | null;
    checkSummary: string | null;
    checkLogTail: string | null;
    testsPassed: number | null;
    testsTotal: number | null;
    lintWarnings: number | null;
    skipReason: string | null;
  }
  const compareVerifications = new Map<
    ComparisonId,
    Map<TaskId, MockCompareCheckCache>
  >();
  const repairedCompareTasks = new Set<TaskId>();
  const workflows = new Map<string, WorkflowRun>();
  const customWorkflowTemplates = new Map<string, CustomWorkflowTemplate>();
  interface MockInstalledSkin {
    detail: SkinDetail;
    assets: Map<string, SkinAssetData>;
  }
  const installedSkins = new Map<string, MockInstalledSkin>();
  let skinSettings: SkinSettings = {
    activeSkinId: "default",
    allowCustomCss: false,
    registryUrls: [],
    safeMode: false,
  };

  const OFFICIAL_REGISTRY_ID = "official";
  const OFFICIAL_REGISTRY_URL =
    "https://raw.githubusercontent.com/ghost0211/Braid/main/marketplace/registry.json";

  let skinRegistrySources: SkinRegistrySource[] = [
    {
      id: OFFICIAL_REGISTRY_ID,
      name: "Braid Official Community Registry",
      url: OFFICIAL_REGISTRY_URL,
      enabled: true,
      builtin: true,
    },
  ];

  function compareMockSemver(installed: string, remote: string): boolean {
    const parse = (raw: string) =>
      raw
        .trim()
        .replace(/^[vV]/, "")
        .split(".")
        .map((part) => Number.parseInt(part, 10) || 0);
    const a = parse(installed);
    const b = parse(remote);
    const maxLen = Math.max(a.length, b.length);
    for (let i = 0; i < maxLen; i += 1) {
      const av = a[i] ?? 0;
      const bv = b[i] ?? 0;
      if (bv > av) return true;
      if (bv < av) return false;
    }
    return false;
  }

  function validateMockRegistryUrl(rawUrl: string): string {
    const trimmed = rawUrl.trim();
    if (!trimmed || /[\s\p{Cc}]/u.test(trimmed)) {
      throw makeError(
        "invalid_path",
        `Invalid registry URL '${rawUrl}': must not contain spaces or control characters.`,
      );
    }
    if (!/^https:\/\/[^\s/]+/i.test(trimmed)) {
      throw makeError(
        "invalid_path",
        `Registry URL must use https://: '${trimmed}'`,
      );
    }
    return trimmed;
  }

  function mockBlueprintsForSource(
    source: SkinRegistrySource,
  ): readonly MockMarketplaceSkin[] {
    if (source.id === OFFICIAL_REGISTRY_ID) {
      return MOCK_OFFICIAL_SKINS;
    }
    const slug =
      source.id.replace(/[^a-z0-9_-]/g, "").slice(0, 24) || "community";
    return [
      {
        entry: {
          id: `${slug}-featured`,
          name: `${source.name} Featured`,
          author: source.name,
          version: "1.0.0",
          description: `Community theme served from ${source.url}`,
          tags: ["dark", "icons"],
          previewSwatches: [
            "#10161d",
            "#18212b",
            "#eef4fb",
            "#34d399",
            "#60a5fa",
          ],
          previewImageUrl: null,
          downloadUrl: `${source.url.replace(/\/[^/]*$/, "")}/${slug}-featured-1.0.0.braid-skin`,
          sha256:
            "7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d",
          sizeBytes: 64_000,
          minAppVersion: "0.5.9",
        },
        manifest: {
          schemaVersion: 1,
          id: `${slug}-featured`,
          name: `${source.name} Featured`,
          author: source.name,
          version: "1.0.0",
          description: `Community theme served from ${source.url}`,
          tags: ["dark", "icons"],
          previewSwatches: [
            "#10161d",
            "#18212b",
            "#eef4fb",
            "#34d399",
            "#60a5fa",
          ],
          variants: {
            dark: {
              "--bg-app": "#10161d",
              "--bg-panel": "#18212b",
              "--text-primary": "#eef4fb",
              "--accent": "#34d399",
              "--text-on-accent": "#10161d",
            },
          },
          codeTheme: { dark: "everforest-dark" },
          background: null,
          fonts: [],
          icons: {},
          iconStrokeWidth: null,
          customCssPath: null,
        },
      },
    ];
  }

  function validateMockSkinId(id: string): string {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) {
      throw makeError(
        "invalid_path",
        `Invalid skin ID '${id}': must match [a-z0-9][a-z0-9_-]{0,63}.`,
      );
    }
    return id;
  }

  function mimeFromMockAssetPath(path: string): string {
    const ext = path.split(".").pop()?.toLowerCase() ?? "";
    const map: Record<string, string> = {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      webp: "image/webp",
      avif: "image/avif",
      svg: "image/svg+xml",
      woff2: "font/woff2",
      ttf: "font/ttf",
      otf: "font/otf",
    };
    return map[ext] ?? "application/octet-stream";
  }

  function normalizeMockSkinManifest(
    raw: SkinManifest,
    availableAssets: Set<string>,
    customCss: string | null,
    effectsCss: string | null = null,
    sceneHtml: string | null = null,
  ): SkinDetail {
    const id = validateMockSkinId(raw.id);
    if (isBuiltinSkinId(id)) {
      throw makeError(
        "conflict",
        `Skin ID '${id}' is reserved for a built-in preset.`,
      );
    }
    if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
      throw makeError(
        "invalid_path",
        `Unsupported schemaVersion ${raw.schemaVersion} (expected 1).`,
      );
    }
    const name = raw.name?.trim();
    if (!name) {
      throw makeError("invalid_path", "Skin manifest name must not be empty.");
    }
    const dark = raw.variants?.dark
      ? filterSafeTokens(raw.variants.dark)
      : null;
    const light = raw.variants?.light
      ? filterSafeTokens(raw.variants.light)
      : null;
    if (!dark && !light) {
      throw makeError(
        "invalid_path",
        "Skin manifest must declare variants.dark and/or variants.light.",
      );
    }
    if (customCss) {
      const validated = sanitizeAndRewriteCustomCss(customCss, (rel) =>
        availableAssets.has(rel) ? `blob:mock/${rel}` : undefined,
      );
      if (validated === null) {
        throw makeError(
          "invalid_path",
          "custom.css contains forbidden directives or external URLs.",
        );
      }
    }
    if (effectsCss) {
      const validatedEffects = sanitizeAndRewriteEffectsCss(
        effectsCss,
        (rel) => (availableAssets.has(rel) ? `blob:mock/${rel}` : undefined),
      );
      if (validatedEffects === null) {
        throw makeError(
          "invalid_path",
          "effects.css contains disallowed selectors, properties, or external URLs.",
        );
      }
    }
    if (sceneHtml) {
      const htmlIssues = inspectSceneHtmlIssues(sceneHtml);
      if (htmlIssues.length > 0) {
        throw makeError("invalid_path", htmlIssues[0]);
      }
    }
    const rawBg = raw.background ?? null;
    const normalizedBackground = sceneHtml
      ? {
          ...(rawBg ?? {}),
          sceneSandbox: {
            ...(rawBg?.sceneSandbox ?? {}),
            entry:
              normalizeSafeSceneHtmlPath(rawBg?.sceneSandbox?.entry) ??
              DEFAULT_SCENE_HTML_PATH,
          },
        }
      : rawBg
        ? { ...rawBg, sceneSandbox: null }
        : null;
    const manifest: SkinManifest = {
      schemaVersion: 1,
      id,
      name,
      author: raw.author ?? null,
      version: raw.version?.trim() || "1.0.0",
      description: raw.description ?? null,
      tags: Array.isArray(raw.tags) ? raw.tags : [],
      previewSwatches: Array.isArray(raw.previewSwatches)
        ? raw.previewSwatches
        : [],
      variants: { dark, light },
      codeTheme: raw.codeTheme ?? null,
      background: normalizedBackground,
      fonts: Array.isArray(raw.fonts) ? raw.fonts : [],
      icons: raw.icons ?? {},
      iconStrokeWidth: raw.iconStrokeWidth ?? null,
      customCssPath: customCss ? (raw.customCssPath ?? "custom.css") : null,
      effectsCssPath: effectsCss ? (raw.effectsCssPath ?? "effects.css") : null,
      effects: raw.effects ?? null,
    };
    const contrastWarnings = computeSkinContrastWarnings(manifest.variants);
    const summary = buildSkinSummary(manifest, {
      builtin: false,
      hasCustomCss: Boolean(customCss),
      hasEffectsCss: Boolean(effectsCss),
      hasSceneSandbox: Boolean(sceneHtml),
      installedAt: Date.now(),
      sha256: `mock-${id}-${Date.now()}`,
    });
    return {
      summary,
      manifest,
      customCss,
      effectsCss,
      sceneHtml,
      contrastWarnings,
      assetFiles: [...availableAssets].sort(),
    };
  }

  const taskEventListeners = new Set<(payload: TaskEventEnvelope) => void>();
  const taskUpdatedListeners = new Set<(payload: Task) => void>();
  const providerUpdatedListeners = new Set<(payload: ProviderInfo) => void>();
  const notificationListeners = new Set<(payload: Notification) => void>();
  const scheduleUpdatedListeners = new Set<(payload: ScheduledTask) => void>();
  const scheduleDeletedListeners = new Set<(payload: string) => void>();

  function emitTaskEvent(
    task: Task,
    turnId: TurnId | null,
    event: TaskEvent,
  ): TaskEventEnvelope {
    const seq = task.lastEventSeq + 1;
    const now = Date.now();
    task.lastEventSeq = seq;
    task.updatedAt = now;
    const envelope: TaskEventEnvelope = {
      taskId: task.id,
      seq,
      ts: now,
      turnId,
      event,
    };
    let history = eventsByTask.get(task.id);
    if (!history) {
      history = [];
      eventsByTask.set(task.id, history);
    }
    history.push(envelope);
    task.lastActivity = compactActivity(eventText(event)) ?? task.lastActivity;
    for (const listener of taskEventListeners) {
      listener(structuredClone(envelope));
    }
    return envelope;
  }

  function emitTaskUpdated(task: Task): void {
    const snapshot = structuredClone(task);
    for (const listener of taskUpdatedListeners) {
      listener(snapshot);
    }
  }

  function emitProviderUpdated(provider: ProviderInfo): void {
    const snapshot = structuredClone(provider);
    for (const listener of providerUpdatedListeners) {
      listener(snapshot);
    }
  }

  function emitNotification(notification: Notification): void {
    const snapshot = structuredClone(notification);
    for (const listener of notificationListeners) {
      listener(snapshot);
    }
  }

  function emitScheduleUpdated(schedule: ScheduledTask): void {
    const snapshot = structuredClone(schedule);
    for (const listener of scheduleUpdatedListeners) {
      listener(snapshot);
    }
  }

  function emitScheduleDeleted(scheduleId: string): void {
    for (const listener of scheduleDeletedListeners) {
      listener(scheduleId);
    }
  }

  function requireSchedule(scheduleId: string): ScheduledTask {
    const schedule = schedules.get(scheduleId);
    if (!schedule) {
      throw makeError("not_found", `Scheduled task '${scheduleId}' not found`);
    }
    return schedule;
  }

  function sortSchedules(list: ScheduledTask[]): ScheduledTask[] {
    return list.sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      if ((a.nextRunAt === null) !== (b.nextRunAt === null)) {
        return a.nextRunAt === null ? 1 : -1;
      }
      if (
        a.nextRunAt !== null &&
        b.nextRunAt !== null &&
        a.nextRunAt !== b.nextRunAt
      ) {
        return a.nextRunAt - b.nextRunAt;
      }
      return b.updatedAt - a.updatedAt;
    });
  }

  function requireTask(taskId: TaskId): Task {
    const task = tasks.get(taskId);
    if (!task) {
      throw makeError("not_found", `Task '${taskId}' not found`);
    }
    return task;
  }

  function workspaceForExternalCwd(cwd: string | null): Workspace | undefined {
    if (!cwd) return undefined;
    const key = (path: string) =>
      normalizePath(path).replace(/\/+$/, "").toLowerCase();
    return [...workspaces.values()].find(
      (workspace) => !workspace.sshHostId && key(workspace.path) === key(cwd),
    );
  }

  function importedExternalTask(
    session: ExternalSessionInfo,
  ): Task | undefined {
    return [...tasks.values()].find(
      (task) =>
        task.provider === session.provider &&
        task.providerSessionId === session.providerSessionId,
    );
  }

  function requireWorkspace(workspaceId: WorkspaceId): Workspace {
    const ws = workspaces.get(workspaceId);
    if (!ws) {
      throw makeError("not_found", `Workspace '${workspaceId}' not found`);
    }
    return ws;
  }

  function ensureDiffStore(taskId: TaskId): TaskDiffStore {
    let store = diffsByTask.get(taskId);
    if (!store) {
      store = { summaries: [], files: {}, byTurn: {} };
      diffsByTask.set(taskId, store);
    }
    return store;
  }

  function clearPendingApprovalsForTask(taskId: TaskId): void {
    for (const [key, item] of pendingApprovals.entries()) {
      if (item.taskId === taskId) {
        pendingApprovals.delete(key);
      }
    }
    for (const [key, item] of pendingQuestions.entries()) {
      if (item.taskId === taskId && item.mode === "blockingRpc") {
        pendingQuestions.delete(key);
      }
    }
  }

  function clearAllPendingQuestionsForTask(taskId: TaskId): void {
    for (const [key, item] of pendingQuestions.entries()) {
      if (item.taskId === taskId) {
        pendingQuestions.delete(key);
      }
    }
  }

  function formatMockPromptReply(
    questions: readonly QuestionItem[],
    answers: readonly QuestionAnswer[],
  ): string {
    const entries: Array<{ num: number; prompt: string; value: string }> = [];
    const formatOne = (
      q: QuestionItem | undefined,
      ans: QuestionAnswer,
    ): string => {
      const parts: string[] = [];
      if (q) {
        for (const optId of ans.selectedOptionIds) {
          const idx = q.options.findIndex((o) => o.id === optId);
          if (idx >= 0) parts.push(`[${idx + 1}] ${q.options[idx].label}`);
        }
        if (parts.length === 0) {
          for (const label of ans.selectedLabels) {
            const idx = q.options.findIndex((o) => o.label === label);
            if (idx >= 0) parts.push(`[${idx + 1}] ${q.options[idx].label}`);
            else if (label.trim()) parts.push(label.trim());
          }
        }
      } else {
        for (const label of ans.selectedLabels) {
          if (label.trim()) parts.push(label.trim());
        }
      }
      const custom = ans.customText?.trim();
      if (custom) {
        parts.push(parts.length === 0 ? custom : `其他：${custom}`);
      }
      return parts.join("；");
    };
    questions.forEach((q, idx) => {
      const ans =
        answers.find((a) => a.questionId === q.id) ??
        (questions.length === 1 && answers.length === 1
          ? answers[0]
          : undefined);
      if (!ans) return;
      const value = formatOne(q, ans);
      if (value) entries.push({ num: idx + 1, prompt: q.prompt.trim(), value });
    });
    if (entries.length === 0) {
      throw makeError("invalid_input", "请至少选择一个选项或填写自定义回答。");
    }
    if (questions.length <= 1 && entries.length === 1) {
      return entries[0].value;
    }
    return entries
      .map((e) => `${e.num}. ${e.prompt}\n-> ${e.value}`)
      .join("\n\n");
  }

  function normalizeMockAnswers(
    questions: readonly QuestionItem[],
    answers: readonly QuestionAnswer[],
  ): QuestionAnswer[] {
    return answers.map((ans) => {
      const q = questions.find((item) => item.id === ans.questionId);
      const selectedOptionIds = [...ans.selectedOptionIds];
      const selectedLabels =
        ans.selectedLabels.length > 0
          ? [...ans.selectedLabels]
          : q
            ? selectedOptionIds
                .map((id) => q.options.find((opt) => opt.id === id)?.label)
                .filter((label): label is string => Boolean(label))
            : [];
      const trimmedCustom = ans.customText?.trim();
      return {
        questionId: ans.questionId,
        selectedOptionIds,
        selectedLabels,
        ...(trimmedCustom ? { customText: trimmedCustom } : {}),
      };
    });
  }

  function recordFileChange(
    task: Task,
    turnId: TurnId,
    scenario: string,
    path: string,
    change: FileChangeKind,
    unifiedDiff: string | null,
  ): void {
    const normalized = normalizePath(path);
    const store = ensureDiffStore(task.id);
    const diffFixture = getDiffFixture(scenario);
    const fixtureSummary = diffFixture?.summaries.find(
      (item) => normalizePath(item.path) === normalized,
    );
    const fixtureFile =
      diffFixture?.files[path] ?? diffFixture?.files[normalized];

    const ws = workspaces.get(task.workspaceId);
    const isNonGitTask = Boolean(ws && !ws.isGit && !task.worktree);
    const effectiveUnified = unifiedDiff ?? fixtureFile?.unified ?? "";
    const counts = countDiffLines(effectiveUnified);
    const summary: FileDiffSummary =
      !isNonGitTask && fixtureSummary
        ? structuredClone(fixtureSummary)
        : {
            path: normalized,
            change: structuredClone(change),
            additions: counts.additions,
            deletions: counts.deletions,
            binary: false,
          };
    const fileDiff: FileDiff =
      !isNonGitTask && fixtureFile
        ? structuredClone(fixtureFile)
        : {
            path: normalized,
            oldText: null,
            newText: null,
            unified: effectiveUnified,
            binary: false,
          };

    const existingIdx = store.summaries.findIndex(
      (item) => normalizePath(item.path) === normalized,
    );
    if (existingIdx >= 0) {
      store.summaries[existingIdx] = summary;
    } else {
      store.summaries.push(summary);
    }
    store.files[normalized] = fileDiff;

    let turnDiff = store.byTurn[turnId];
    if (!turnDiff) {
      turnDiff = { summaries: [], files: {} };
      store.byTurn[turnId] = turnDiff;
    }
    const turnIdx = turnDiff.summaries.findIndex(
      (item) => normalizePath(item.path) === normalized,
    );
    if (turnIdx >= 0) {
      turnDiff.summaries[turnIdx] = structuredClone(summary);
    } else {
      turnDiff.summaries.push(structuredClone(summary));
    }
    turnDiff.files[normalized] = structuredClone(fileDiff);

    if (fileDiff.newText !== null) {
      fileContents.set(normalized, {
        text: fileDiff.newText,
        binary: fileDiff.binary,
        size: new TextEncoder().encode(fileDiff.newText).byteLength,
      });
    }

    task.diffStats = computeDiffStats(store.summaries);
    emitTaskUpdated(task);
  }

  function waitDelay(
    delayMs: number,
    control: ActiveTurnControl,
    yieldToBrowser = false,
  ): Promise<"proceed" | "cancelled" | "aborted"> {
    if (control.aborted) {
      return Promise.resolve("aborted");
    }
    if (delayMs <= 0 && !yieldToBrowser) {
      return Promise.resolve("proceed");
    }
    if (control.cancelled) {
      return Promise.resolve("cancelled");
    }
    const scaledMs = delayMs / speed;
    if (scaledMs <= 0.5 && !yieldToBrowser) {
      return Promise.resolve("proceed");
    }
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        control.cancelWaiters.delete(wake);
        resolve(control.aborted ? "aborted" : "cancelled");
      };
      const timer = setTimeout(() => {
        control.cancelWaiters.delete(wake);
        resolve("proceed");
      }, scaledMs);
      control.cancelWaiters.add(wake);
    });
  }

  function waitPermission(
    requestId: string,
    control: ActiveTurnControl,
  ): Promise<
    | { kind: "responded"; optionId: string }
    | { kind: "cancelled" }
    | { kind: "aborted" }
  > {
    if (control.aborted) {
      return Promise.resolve({ kind: "aborted" });
    }
    if (control.cancelled) {
      return Promise.resolve({ kind: "cancelled" });
    }
    const early = control.earlyPermissions.get(requestId);
    if (early !== undefined) {
      control.earlyPermissions.delete(requestId);
      return Promise.resolve({ kind: "responded", optionId: early });
    }
    return new Promise((resolve) => {
      const onCancel = () => {
        control.pendingPermissions.delete(requestId);
        control.cancelWaiters.delete(onCancel);
        resolve(control.aborted ? { kind: "aborted" } : { kind: "cancelled" });
      };
      control.cancelWaiters.add(onCancel);
      control.pendingPermissions.set(requestId, (optionId) => {
        control.cancelWaiters.delete(onCancel);
        resolve({ kind: "responded", optionId });
      });
    });
  }

  function emitSessionStartup(task: Task): void {
    const models =
      seed.modelsByProvider[providerKind(task.provider)] ??
      seed.modelsByProvider.mock;
    const modes =
      seed.modesByProvider[providerKind(task.provider)] ??
      seed.modesByProvider.mock;
    const sessionId =
      task.providerSessionId ?? `${task.provider}-session-${ulid()}`;
    task.providerSessionId = sessionId;
    if (!task.model) {
      task.model = models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? null;
    }
    if (!task.mode) {
      task.mode = modes[0]?.id ?? null;
    }
    emitTaskEvent(task, null, {
      type: "sessionStarted",
      providerSessionId: sessionId,
      models: structuredClone(models),
      modes: structuredClone(modes),
      currentModel: task.model,
      currentMode: task.mode,
    });
    emitTaskEvent(task, null, {
      type: "commandsAvailable",
      commands: structuredClone(
        seed.commandsByProvider[providerKind(task.provider)] ?? seed.commands,
      ),
    });
  }

  async function runFixtureTurn(
    task: Task,
    turnId: TurnId,
    scenario: string,
    steps: FixtureStep[],
    callerContent: ContentBlock[],
    control: ActiveTurnControl,
  ): Promise<void> {
    const startedAt = Date.now();
    const nextTurnNumber = (turnCountByTask.get(task.id) ?? 0) + 1;
    turnCountByTask.set(task.id, nextTurnNumber);

    let priorItemIds = usedItemIdsByTask.get(task.id);
    if (!priorItemIds) {
      priorItemIds = new Set<string>();
      usedItemIdsByTask.set(task.id, priorItemIds);
    }
    const itemIdMap = new Map<string, string>();
    const emittedItemIds = new Set<string>();
    const decisions = new Map<string, string>();
    const requestOptions = new Map<string, PermissionOption[]>();

    const emitCancelled = () => {
      clearPendingApprovalsForTask(task.id);
      emitTaskEvent(task, turnId, {
        type: "turnCompleted",
        turnId,
        stopReason: "cancelled",
        usage: null,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
      task.status = "cancelled";
      task.unread = true;
      emitTaskUpdated(task);
    };

    let immediateEvents = 0;
    try {
      for (const step of steps) {
        if (!conditionMatches(step.when, decisions, requestOptions)) {
          continue;
        }

        if (step.kind === "event") {
          // Keep long zero-delay recordings responsive and allow React to
          // render between batches while preserving fixture order.
          immediateEvents = step.delayMs === 0 ? immediateEvents + 1 : 0;
          const yieldToBrowser =
            import.meta.env.MODE !== "test" && immediateEvents >= 16;
          if (yieldToBrowser) immediateEvents = 0;
          const outcome =
            step.delayMs > 0 || yieldToBrowser
              ? await waitDelay(step.delayMs, control, yieldToBrowser)
              : control.aborted
                ? "aborted"
                : control.cancelled
                  ? "cancelled"
                  : "proceed";
          if (outcome === "aborted") {
            return;
          }
          if (outcome === "cancelled") {
            emitCancelled();
            return;
          }

          const rewritten = rewriteFixtureEvent(
            step.event,
            turnId,
            nextTurnNumber,
            callerContent,
            priorItemIds,
            itemIdMap,
            emittedItemIds,
          );

          if (rewritten.type === "permissionRequested") {
            requestOptions.set(rewritten.requestId, rewritten.options);
          }

          emitTaskEvent(task, turnId, rewritten);

          switch (rewritten.type) {
            case "titleSuggested":
              if (
                task.parent?.kind !== "handoff" &&
                !task.title.endsWith(" · 分支")
              ) {
                task.title = rewritten.title;
                emitTaskUpdated(task);
              }
              break;
            case "modelChanged":
              task.model = rewritten.model;
              emitTaskUpdated(task);
              break;
            case "modeChanged":
              task.mode = rewritten.mode;
              emitTaskUpdated(task);
              break;
            case "fileChanged":
              recordFileChange(
                task,
                turnId,
                scenario,
                rewritten.path,
                rewritten.change,
                rewritten.unifiedDiff,
              );
              break;
            case "permissionRequested": {
              const allowOption = rewritten.options.find(
                (opt) => opt.kind === "allowOnce" || opt.kind === "allowAlways",
              );
              if (task.approvalPolicy === "fullAuto" && allowOption) {
                control.earlyPermissions.set(
                  rewritten.requestId,
                  allowOption.id,
                );
                emitTaskEvent(task, turnId, {
                  type: "permissionResolved",
                  requestId: rewritten.requestId,
                  optionId: allowOption.id,
                  byPolicy: true,
                });
              } else {
                const approval: PendingApproval = {
                  taskId: task.id,
                  taskTitle: task.title,
                  provider: task.provider,
                  requestId: rewritten.requestId,
                  title: rewritten.title,
                  detail: rewritten.detail,
                  options: structuredClone(rewritten.options),
                  requestedAt: Date.now(),
                };
                pendingApprovals.set(
                  `${task.id}:${rewritten.requestId}`,
                  approval,
                );
                task.status = "awaitingApproval";
                emitTaskUpdated(task);
                emitNotification({
                  kind: "approval",
                  taskId: task.id,
                  message: rewritten.title,
                });
              }
              break;
            }
            case "turnCompleted":
              clearPendingApprovalsForTask(task.id);
              task.status =
                rewritten.stopReason === "cancelled"
                  ? "cancelled"
                  : rewritten.stopReason === "error"
                    ? "failed"
                    : "idle";
              task.unread = true;
              emitTaskUpdated(task);
              break;
            default:
              break;
          }
        } else if (step.kind === "awaitCancelPoint") {
          await Promise.resolve();
          if (control.aborted) {
            return;
          }
          if (control.cancelled) {
            emitCancelled();
            return;
          }
        } else if (step.kind === "awaitPermission") {
          const outcome = await waitPermission(step.requestId, control);
          if (outcome.kind === "aborted") {
            return;
          }
          if (outcome.kind === "cancelled") {
            emitCancelled();
            return;
          }
          decisions.set(step.requestId, outcome.optionId);
        } else if (step.kind === "exit") {
          const outcome = await waitDelay(step.delayMs, control);
          if (outcome === "aborted") {
            return;
          }
          if (outcome === "cancelled") {
            emitCancelled();
            return;
          }
          clearPendingApprovalsForTask(task.id);
          const message = `Mock provider process exited unexpectedly with code ${step.exitCode}`;
          emitTaskEvent(task, turnId, {
            type: "error",
            message,
            recoverable: true,
            raw: `{"exit":${step.exitCode}}`,
          });
          task.status = "failed";
          task.unread = true;
          emitTaskUpdated(task);
          emitNotification({
            kind: "error",
            taskId: task.id,
            message,
          });
          return;
        }
      }
    } finally {
      for (const itemId of emittedItemIds) {
        priorItemIds.add(itemId);
      }
      if (activeTurns.get(task.id)?.turnId === turnId) {
        activeTurns.delete(task.id);
      }
    }
  }

  async function runMockQuestionnaireTurn(
    task: Task,
    turnId: TurnId,
    callerContent: ContentBlock[],
    blocking: boolean,
    control: ActiveTurnControl,
  ): Promise<void> {
    const startedAt = Date.now();
    const nextTurnNumber = (turnCountByTask.get(task.id) ?? 0) + 1;
    turnCountByTask.set(task.id, nextTurnNumber);
    const requestId = `mock-q-${blocking ? "rpc" : "prompt"}-${nextTurnNumber}`;
    const itemId = `mock-q-item-${nextTurnNumber}`;
    const questions: QuestionItem[] = [
      {
        id: "q1",
        header: "目标环境",
        prompt: "本次部署优先发布到哪个环境？",
        options: [
          {
            id: "opt_1",
            label: "Staging 预发环境",
            description: "先完整跑通回归验证与灰度监控",
            recommended: true,
          },
          {
            id: "opt_2",
            label: "Production 生产环境",
            description: "直接全量发布到正式集群",
            recommended: false,
          },
        ],
        multiSelect: false,
        allowOther: true,
        isSecret: false,
      },
      {
        id: "q2",
        header: "验证范围",
        prompt: "上线前需要附带执行哪些检查？",
        options: [
          {
            id: "opt_1",
            label: "Rust 离线单测",
            description: "覆盖协议、Core 与多 Provider",
            recommended: true,
          },
          {
            id: "opt_2",
            label: "前端 Vitest 门禁",
            description: "包含 i18n 与无障碍测试",
            recommended: false,
          },
        ],
        multiSelect: true,
        allowOther: true,
        isSecret: false,
      },
    ];

    try {
      emitTaskEvent(task, turnId, {
        type: "turnStarted",
        turnId,
        content: structuredClone(callerContent),
      });
      const mode = blocking ? "blockingRpc" : "promptReply";
      const title = blocking ? "确认部署参数（阻塞模式）" : "确认部署参数";
      emitTaskEvent(task, turnId, {
        type: "questionRequested",
        requestId,
        itemId,
        title,
        mode,
        questions,
      });
      pendingQuestions.set(`${task.id}:${requestId}`, {
        taskId: task.id,
        taskTitle: task.title,
        provider: task.provider,
        requestId,
        itemId,
        title,
        mode,
        questions: structuredClone(questions),
        requestedAt: Date.now(),
      });
      if (blocking) {
        task.status = "awaitingApproval";
        emitTaskUpdated(task);
        emitNotification({
          kind: "approval",
          taskId: task.id,
          message: title,
        });
        const early = control.earlyQuestions.get(requestId);
        let response = early;
        if (early) {
          control.earlyQuestions.delete(requestId);
        } else {
          response = await new Promise<
            { answers: QuestionAnswer[]; dismissed: boolean } | undefined
          >((resolve) => {
            const onCancel = () => {
              control.pendingQuestions.delete(requestId);
              resolve(undefined);
            };
            control.cancelWaiters.add(onCancel);
            control.pendingQuestions.set(requestId, (ans) => {
              control.cancelWaiters.delete(onCancel);
              resolve(ans);
            });
          });
        }
        if (control.aborted) return;
        if (control.cancelled || !response) {
          clearPendingApprovalsForTask(task.id);
          emitTaskEvent(task, turnId, {
            type: "turnCompleted",
            turnId,
            stopReason: "cancelled",
            usage: null,
            durationMs: Math.max(0, Date.now() - startedAt),
          });
          task.status = "cancelled";
          task.unread = true;
          emitTaskUpdated(task);
          return;
        }
        const msgId = `mock-q-reply-${nextTurnNumber}`;
        const replyText = response.dismissed
          ? "已跳过问卷，继续按默认配置推进。"
          : `已收到你的确认：\n${formatMockPromptReply(questions, response.answers)}`;
        emitTaskEvent(task, turnId, {
          type: "messageDelta",
          itemId: msgId,
          text: replyText,
        });
        emitTaskEvent(task, turnId, { type: "messageDone", itemId: msgId });
      }
      clearPendingApprovalsForTask(task.id);
      emitTaskEvent(task, turnId, {
        type: "turnCompleted",
        turnId,
        stopReason: "endTurn",
        usage: { input: 1200, output: 180, cached: 600, reasoning: 40 },
        durationMs: Math.max(20, Date.now() - startedAt),
      });
      task.status = "idle";
      task.unread = true;
      emitTaskUpdated(task);
    } finally {
      if (activeTurns.get(task.id) === control) {
        activeTurns.delete(task.id);
      }
    }
  }

  async function startPromptOnTask(
    task: Task,
    content: ContentBlock[],
  ): Promise<TurnId> {
    if (task.status === "running" || task.status === "awaitingApproval") {
      throw makeError(
        "conflict",
        `Task '${task.id}' already has a turn in progress`,
      );
    }
    const pendingPromptQs = [...pendingQuestions.values()].filter(
      (q) => q.taskId === task.id && q.mode === "promptReply",
    );
    const hasImage = content.some((block) => "image" in block);
    if (pendingPromptQs.length > 0) {
      if (hasImage) {
        throw makeError(
          "invalid_input",
          "当前有待回答问卷，暂不支持附带图片回复。请先移除图片附件，或直接通过上方问卷卡片提交。",
        );
      }
      const plainText = content
        .flatMap((block) => ("text" in block ? [block.text.text.trim()] : []))
        .filter(Boolean)
        .join("\n");
      for (const q of pendingPromptQs) {
        pendingQuestions.delete(`${task.id}:${q.requestId}`);
        emitTaskEvent(task, null, {
          type: "questionResolved",
          requestId: q.requestId,
          answers:
            plainText && q.questions[0]
              ? [
                  {
                    questionId: q.questions[0].id,
                    selectedOptionIds: [],
                    selectedLabels: [],
                    customText: plainText,
                  },
                ]
              : [],
          dismissed: false,
        });
      }
    }

    const currentRotation = rotationByTask.get(task.id) ?? 0;
    const { scenario, nextRotationIndex } = resolveScenarioName(
      content,
      currentRotation,
    );
    const isBuiltinQuestion =
      scenario === "questionnaire" || scenario === "questionnaire-blocking";
    const steps = isBuiltinQuestion ? [] : await loadScenarioSteps(scenario);
    rotationByTask.set(task.id, nextRotationIndex);

    if (task.status === "disconnected" || task.status === "failed") {
      task.status = "starting";
      emitTaskUpdated(task);
      emitSessionStartup(task);
    }

    const turnId = ulid();
    const control: ActiveTurnControl = {
      turnId,
      cancelled: false,
      aborted: false,
      cancelWaiters: new Set(),
      pendingPermissions: new Map(),
      earlyPermissions: new Map(),
      pendingQuestions: new Map(),
      earlyQuestions: new Map(),
    };
    activeTurns.set(task.id, control);

    task.status = "running";
    task.unread = false;
    task.updatedAt = Date.now();
    emitTaskUpdated(task);

    if (isBuiltinQuestion) {
      void runMockQuestionnaireTurn(
        task,
        turnId,
        content,
        scenario === "questionnaire-blocking",
        control,
      );
    } else {
      void runFixtureTurn(task, turnId, scenario, steps, content, control);
    }
    return turnId;
  }

  function resolveSeededApproval(
    task: Task,
    requestId: string,
    optionId: string,
  ): void {
    const turnId = "turn-seed-await-1";
    const approved = optionId === "allow";
    emitTaskEvent(task, turnId, {
      type: "toolCallUpdated",
      itemId: "seed-tool-await-1",
      status: "inProgress",
      title: null,
      output: null,
      locations: null,
    });
    if (approved) {
      emitTaskEvent(task, turnId, {
        type: "toolCallUpdated",
        itemId: "seed-tool-await-1",
        status: "completed",
        title: null,
        output: {
          terminal: {
            output:
              "Command exited with code 0.\n\nCommand output:\nAll 12 migrations validated cleanly.\n",
            exitCode: 0,
          },
        },
        locations: null,
      });
      emitTaskEvent(task, turnId, {
        type: "messageDelta",
        itemId: "seed-msg-await-result",
        text: "迁移预检脚本已执行完成，全部 12 个迁移脚本均通过校验。",
      });
    } else {
      emitTaskEvent(task, turnId, {
        type: "toolCallUpdated",
        itemId: "seed-tool-await-1",
        status: "failed",
        title: null,
        output: {
          text: {
            text: `permission check failed for request ${requestId}: user denied permission to run command.`,
          },
        },
        locations: null,
      });
      emitTaskEvent(task, turnId, {
        type: "messageDelta",
        itemId: "seed-msg-await-result",
        text: "已拒绝该命令执行，未对工作区做任何改动。",
      });
    }
    emitTaskEvent(task, turnId, {
      type: "messageDone",
      itemId: "seed-msg-await-result",
    });
    emitTaskEvent(task, turnId, {
      type: "turnCompleted",
      turnId,
      stopReason: "endTurn",
      usage: { input: 6400, output: 112, cached: 4096, reasoning: 32 },
      durationMs: 1420,
    });
    task.status = "idle";
    task.unread = true;
    emitTaskUpdated(task);
  }

  function requireSshHost(id: string) {
    const host = sshHosts.get(id);
    if (!host) throw makeError("not_found", "SSH 主机不存在。");
    return host;
  }

  function remotePath(path: string) {
    if (
      !path.startsWith("/") ||
      path.split("/").includes("..") ||
      path.includes("\0")
    ) {
      throw makeError("invalid_path", "请输入 POSIX 绝对路径。");
    }
    return (
      "/" +
      path
        .split("/")
        .filter((part) => part && part !== ".")
        .join("/")
    );
  }

  function addRemoteDirWithAncestors(dirs: Set<string>, target: string) {
    dirs.add("/");
    const parts = target.split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current += `/${part}`;
      dirs.add(current);
    }
  }

  function hostRemoteDirs(sshHostId: string): Set<string> {
    let dirs = remoteDirsByHost.get(sshHostId);
    if (!dirs) {
      dirs = new Set<string>();
      for (const preset of [
        "/home/dev/projects/api-service",
        "/home/dev/projects/braid-demo/docs",
        "/home/dev/projects/braid-demo/src",
        "/home/dev/projects/工具 箱",
        "/home/dev/workspace",
        "/opt",
        "/tmp",
        "/var",
      ]) {
        addRemoteDirWithAncestors(dirs, preset);
      }
      const host = sshHosts.get(sshHostId);
      if (host?.defaultRemoteRoot) {
        addRemoteDirWithAncestors(dirs, remotePath(host.defaultRemoteRoot));
      }
      remoteDirsByHost.set(sshHostId, dirs);
    }
    for (const ws of workspaces.values()) {
      if (ws.sshHostId === sshHostId) {
        addRemoteDirWithAncestors(dirs, remotePath(ws.path));
      }
    }
    return dirs;
  }

  function validateCreateRemoteDir(path: string): string {
    if (
      !path.startsWith("/") ||
      path.includes("\0") ||
      // biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters in POSIX paths
      /[\x00-\x1f\x7f]/.test(path)
    ) {
      throw makeError(
        "invalid_path",
        "远端目录须为合法的 POSIX 绝对路径，不能包含 .. 或控制字符。",
      );
    }
    const rawParts = path.split("/").filter((part) => part.length > 0);
    if (rawParts.length === 0) {
      throw makeError("invalid_path", "不能将根目录 / 作为新建目录。");
    }
    for (const part of rawParts) {
      if (part === "." || part === "..") {
        throw makeError(
          "invalid_path",
          "远端目录须为合法的 POSIX 绝对路径，不能包含 . 或 ..。",
        );
      }
      const lower = part.toLowerCase();
      if (lower === ".ssh" || lower === ".git") {
        throw makeError(
          "invalid_path",
          "不能在受保护目录（.ssh / .git）内创建远端目录。",
        );
      }
    }
    return `/${rawParts.join("/")}`;
  }

  function validateSshHost(host: SshHostConfig) {
    const inputs = [
      host.host,
      host.name,
      host.user,
      host.identityFile,
      host.defaultRemoteRoot,
      host.agyCommand,
      host.codexCommand,
      host.claudeCommand ?? null,
      host.opencodeCommand ?? null,
      host.piCommand ?? null,
      ...host.extraSshArgs,
    ];
    if (
      !/^[A-Za-z0-9_][A-Za-z0-9_.:%-]*$/.test(host.host) ||
      !host.name.trim() ||
      inputs.some((value) => /[\r\n\0]|PRIVATE KEY-----/i.test(value ?? "")) ||
      (host.identityFile !== null &&
        !/^(?:\/|~\/|[A-Za-z]:[\\/]|\\\\)/.test(host.identityFile)) ||
      (host.port !== null &&
        (!Number.isInteger(host.port) || host.port < 1 || host.port > 65535))
    ) {
      throw makeError(
        "invalid_path",
        "请填写有效的 SSH 主机信息。私钥字段只接受本机文件路径。",
      );
    }
    if (host.defaultRemoteRoot) remotePath(host.defaultRemoteRoot);
    for (const cmd of [
      host.agyCommand,
      host.codexCommand,
      host.claudeCommand,
      host.opencodeCommand,
      host.piCommand,
    ]) {
      if (cmd && !isValidRemoteCommand(cmd)) {
        throw makeError(
          "invalid_path",
          "远端 Agent 命令须为命令名或 POSIX 绝对路径。",
        );
      }
    }
  }

  type BuiltinRemoteKind = "agy" | "codex" | "claude" | "opencode" | "pi";
  type ParsedRemote =
    | { hostId: string; kind: BuiltinRemoteKind; isCustomAcp: false }
    | {
        hostId: string;
        kind: `acp:${string}`;
        slug: string;
        isCustomAcp: true;
      };

  function customAcpProviderId(
    slug: string,
    sshHostId?: string | null,
  ): string {
    const host = sshHostId?.trim();
    return host ? `ssh:${host}:acp:${slug}` : `acp:${slug}`;
  }

  function parseCustomAcpId(
    id: string,
  ): { hostId: string | null; slug: string } | null {
    if (id.startsWith("acp:")) {
      const slug = id.slice(4);
      return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(slug)
        ? { hostId: null, slug }
        : null;
    }
    const parsed = parseRemoteProviderId(id);
    if (parsed?.isCustomAcp) {
      return { hostId: parsed.hostId, slug: parsed.slug };
    }
    return null;
  }

  function providerKind(id: string) {
    const parsed = parseRemoteProviderId(id);
    if (parsed) {
      return parsed.isCustomAcp ? id : parsed.kind;
    }
    return id;
  }

  function parseRemoteProviderId(id: string): ParsedRemote | null {
    if (!id.startsWith("ssh:")) return null;
    const rest = id.slice(4);
    const sep = rest.indexOf(":");
    if (sep <= 0) return null;
    const hostId = rest.slice(0, sep);
    const kind = rest.slice(sep + 1);
    if (
      kind === "agy" ||
      kind === "codex" ||
      kind === "claude" ||
      kind === "opencode" ||
      kind === "pi"
    ) {
      return { hostId, kind, isCustomAcp: false };
    }
    if (kind.startsWith("acp:")) {
      const slug = kind.slice(4);
      if (/^[a-z0-9][a-z0-9_-]{0,39}$/.test(slug)) {
        return { hostId, kind: `acp:${slug}`, slug, isCustomAcp: true };
      }
    }
    return null;
  }

  function remoteLabelForKind(kind: BuiltinRemoteKind): string {
    return kind === "agy"
      ? "Antigravity"
      : kind === "claude"
        ? "Claude Code"
        : kind === "opencode"
          ? "OpenCode"
          : kind === "pi"
            ? "Pi"
            : "Codex";
  }

  function remoteCommandForHost(
    host: SshHostConfig,
    kind: BuiltinRemoteKind,
  ): string | null | undefined {
    return kind === "agy"
      ? host.agyCommand
      : kind === "claude"
        ? host.claudeCommand
        : kind === "opencode"
          ? host.opencodeCommand
          : kind === "pi"
            ? host.piCommand
            : host.codexCommand;
  }

  function isValidRemoteCommand(command: string): boolean {
    if (/[\r\n\0]|PRIVATE KEY-----/i.test(command)) return false;
    if (command.startsWith("/")) {
      return !command.split("/").includes("..");
    }
    return !command.startsWith("-") && /^[A-Za-z0-9._-]+$/.test(command);
  }

  function makeDisabledProviderInfo(
    id: string,
    displayName: string,
  ): ProviderInfo {
    return {
      id,
      displayName,
      status: "notInstalled",
      version: null,
      executable: null,
      capabilities: {
        loadSession: false,
        setModel: false,
        setMode: false,
        images: false,
        slashCommands: false,
        plan: false,
        usage: false,
      },
      statusDetail: "已停用",
    };
  }

  function isBuiltinAutoDisableProviderId(id: string): boolean {
    if (id === "mock" || id.startsWith("acp:")) return false;
    const remote = parseRemoteProviderId(id);
    if (remote) return !remote.isCustomAcp;
    return (
      id === "agy" ||
      id === "codex" ||
      id === "claude" ||
      id === "opencode" ||
      id === "pi" ||
      id === "kimi" ||
      id === "minimax"
    );
  }

  function defaultConfigForProvider(id: string): ProviderConfig {
    const info = providers.get(id) ?? seedProviders.get(id);
    if (
      info &&
      info.status === "notInstalled" &&
      isBuiltinAutoDisableProviderId(id)
    ) {
      return { ...defaultProviderConfig(), enabled: false };
    }
    return defaultProviderConfig();
  }

  function isProviderEffectivelyEnabled(id: string): boolean {
    const cfg = providerConfigs.get(id) ?? defaultConfigForProvider(id);
    const remote = parseRemoteProviderId(id);
    if (remote) {
      const host = sshHosts.get(remote.hostId);
      return Boolean(host?.enabled) && cfg.enabled;
    }
    return cfg.enabled;
  }

  function buildRemoteProviderInfo(
    host: SshHostConfig,
    kind: BuiltinRemoteKind,
  ): ProviderInfo | null {
    const base =
      kind === "pi"
        ? remotePiTemplate
        : kind === "opencode"
          ? (seedProviders.get("opencode") ?? remoteOpenCodeTemplate)
          : seedProviders.get(kind);
    if (!base) return null;
    const id = `ssh:${host.id}:${kind}`;
    const displayName = `${remoteLabelForKind(kind)} · ${host.name}`;
    const cfg = providerConfigs.get(id) ?? defaultProviderConfig();
    if (!host.enabled || !cfg.enabled) {
      return makeDisabledProviderInfo(id, displayName);
    }
    return {
      ...structuredClone(base),
      id,
      displayName,
      version: installedVersions.get(id) ?? base.version,
      executable: cfg.executable ?? remoteCommandForHost(host, kind) ?? kind,
      status: "ready",
      statusDetail: null,
    };
  }

  function checkProviderUpdate(id: ProviderId): ProviderUpdateInfo {
    const provider = providers.get(id);
    const currentVersion =
      isProviderEffectivelyEnabled(id) && provider?.status !== "notInstalled"
        ? (provider?.version ?? null)
        : null;
    const parsed = parseRemoteProviderId(id);
    const kind = parsed ? (parsed.isCustomAcp ? id : parsed.kind) : id;
    const latestVersion = currentVersion
      ? kind === "codex"
        ? "0.175.0"
        : ["agy", "claude", "opencode", "pi"].includes(kind)
          ? currentVersion
          : null
      : null;
    return {
      providerId: id,
      status: latestVersion
        ? latestVersion === currentVersion
          ? "upToDate"
          : "updateAvailable"
        : "unsupported",
      currentVersion,
      latestVersion,
      canAutoUpdate: latestVersion !== null,
      error: null,
      checkedAt: Date.now(),
    };
  }

  function hostTasksActive(id: string) {
    return [...tasks.values()].some(
      (task) =>
        task.provider.startsWith(`ssh:${id}:`) &&
        ["starting", "running", "awaitingApproval"].includes(task.status),
    );
  }

  async function createTask(
    input: CreateTaskInput,
    parent?: Task["parent"],
    reuse?: Task,
  ): Promise<Task> {
    const isScratch = isScratchWorkspaceId(input.workspaceId);
    const ws = isScratch
      ? scratchWorkspace
      : requireWorkspace(input.workspaceId);
    const remoteHostId = input.provider.startsWith("ssh:")
      ? input.provider.split(":")[1]
      : null;
    if (
      (!isScratch && remoteHostId !== (ws.sshHostId ?? null)) ||
      (remoteHostId &&
        (!requireSshHost(remoteHostId).enabled ||
          !isProviderEffectivelyEnabled(input.provider)))
    ) {
      throw makeError("conflict", "请选择与工作区位于同一主机的可用 Agent。");
    }
    const id = ulid();
    const now = Date.now();
    const firstText = input.initialPrompt.find((block) => "text" in block);
    const fallbackTitle =
      firstText && "text" in firstText
        ? firstText.text.text.trim().slice(0, 40) || "新任务"
        : "新任务";
    const slug = id.slice(-8).toLowerCase();
    const currentWsBranch = workspaceBranches.get(ws.id)?.current ?? "main";
    const resolvedBaseBranch = input.baseBranch?.trim() || currentWsBranch;
    const worktree =
      !isScratch && input.useWorktree
        ? {
            path: ws.sshHostId
              ? "/home/dev/.local/share/braid/worktrees/" +
                ws.name +
                "-" +
                slug +
                "/task-" +
                slug
              : `C:\\Users\\demo\\AppData\\Local\\Braid\\worktrees\\${ws.name}-${slug}\\task-${slug}`,
            branch: `braid/task-${slug}`,
            baseBranch: resolvedBaseBranch,
            baseCommit: "a1b2c3d4",
          }
        : null;
    const models =
      seed.modelsByProvider[providerKind(input.provider)] ??
      seed.modelsByProvider.mock;
    const modes =
      seed.modesByProvider[providerKind(input.provider)] ??
      seed.modesByProvider.mock;

    const task: Task = {
      id,
      workspaceId: ws.id,
      title: input.title?.trim() || fallbackTitle,
      provider: input.provider,
      model:
        input.model ??
        models.find((m) => m.isDefault)?.id ??
        models[0]?.id ??
        null,
      mode: input.mode ?? modes[0]?.id ?? null,
      effort: input.effort ?? null,
      approvalPolicy: input.approvalPolicy,
      status: input.initialPrompt.length > 0 ? "starting" : "idle",
      unread: false,
      cwd:
        reuse &&
        (!isScratch ||
          (reuse.provider.startsWith("ssh:")
            ? reuse.provider.split(":")[1]
            : null) === remoteHostId)
          ? reuse.cwd
          : worktree
            ? worktree.path
            : isScratch && remoteHostId
              ? "/home/dev/.braid/scratch"
              : ws.path,
      worktree: reuse ? reuse.worktree : worktree,
      parent: parent ?? undefined,
      providerSessionId: null,
      diffStats: { files: 0, additions: 0, deletions: 0 },
      pinned: false,
      archived: false,
      createdAt: now,
      updatedAt: now,
      lastEventSeq: 0,
    };
    tasks.set(id, task);
    eventsByTask.set(id, []);
    emitSessionStartup(task);
    emitTaskUpdated(task);

    if (input.initialPrompt.length > 0) {
      await startPromptOnTask(task, input.initialPrompt);
    }
    return structuredClone(task);
  }

  const mockGatewayHostDefault = "Workstation-Win11";
  const mockTailscaleIp = "100.88.12.34";
  let mockGatewayConfig: RemoteGatewayConfig = {
    enabled: true,
    bindMode: "tailscale",
    customBindIp: null,
    port: 7433,
    hostName: null,
    allowLan: false,
  };
  let localMcpEnabled = false;
  function localMcpStatus(): LocalMcpStatus {
    return {
      enabled: localMcpEnabled,
      running: localMcpEnabled,
      baseUrl: localMcpEnabled ? "http://127.0.0.1:17433" : null,
      cliPath: "braid",
    };
  }
  let mockGatewayRunning = true;
  let mockGatewayPairingSeq = 0;
  const mockGatewayDevices: RemoteGatewayDevice[] = [
    {
      id: "dev-mock-pixel-9-pro",
      name: "Pixel 9 Pro",
      platform: "android",
      appVersion: "0.4.0",
      createdAt: Date.now() - 3 * MS_PER_DAY,
      lastSeenAt: Date.now() - 4 * MS_PER_MINUTE,
      revokedAt: null,
      online: true,
    },
  ];

  function isValidMockIp(raw: string): boolean {
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
    if (ipv4) {
      return ipv4
        .slice(1)
        .every((part) => Number(part) >= 0 && Number(part) <= 255);
    }
    if (raw === "::1" || raw === "::") return true;
    return /^[0-9a-fA-F:]+$/.test(raw) && raw.includes(":");
  }

  function isMockTailscaleIp(ip: string): boolean {
    const m = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
    if (!m) return false;
    const second = Number(m[1]);
    return second >= 64 && second <= 127;
  }

  function isMockLoopbackIp(ip: string): boolean {
    return ip === "::1" || ip.startsWith("127.");
  }

  function buildMockGatewayStatus(): RemoteGatewayStatus {
    const activeCount = mockGatewayDevices.filter(
      (d) => d.revokedAt === null,
    ).length;
    const effectiveHost =
      mockGatewayConfig.hostName?.trim() || mockGatewayHostDefault;
    if (!mockGatewayRunning) {
      return {
        running: false,
        enabled: mockGatewayConfig.enabled,
        bindMode: mockGatewayConfig.bindMode,
        listenAddr: null,
        baseUrl: null,
        tailscaleIp: null,
        fallbackToLoopback: false,
        fallbackReason: null,
        hostName: effectiveHost,
        pairedDeviceCount: activeCount,
        activeWsConnections: 0,
      };
    }

    let ip = "127.0.0.1";
    let tailscaleIp: string | null = null;
    if (mockGatewayConfig.bindMode === "tailscale") {
      ip = mockTailscaleIp;
      tailscaleIp = mockTailscaleIp;
    } else if (mockGatewayConfig.bindMode === "loopback") {
      ip = "127.0.0.1";
    } else if (mockGatewayConfig.customBindIp) {
      ip = mockGatewayConfig.customBindIp.trim();
      if (isMockTailscaleIp(ip)) tailscaleIp = ip;
    }
    const hostPart = ip.includes(":") ? `[${ip}]` : ip;
    const listenAddr = `${hostPart}:${mockGatewayConfig.port}`;
    return {
      running: true,
      enabled: mockGatewayConfig.enabled,
      bindMode: mockGatewayConfig.bindMode,
      listenAddr,
      baseUrl: `http://${listenAddr}`,
      tailscaleIp,
      fallbackToLoopback: false,
      fallbackReason: null,
      hostName: effectiveHost,
      pairedDeviceCount: activeCount,
      activeWsConnections: activeCount > 0 ? 1 : 0,
    };
  }

  function renderMockQrSvg(uri: string): string {
    const size = 29;
    const quiet = 4;
    const total = size + quiet * 2;
    const grid = Array.from({ length: size }, () =>
      Array<boolean>(size).fill(false),
    );
    const reserved = Array.from({ length: size }, () =>
      Array<boolean>(size).fill(false),
    );

    const placeFinder = (ox: number, oy: number) => {
      for (let dy = -1; dy <= 7; dy += 1) {
        for (let dx = -1; dx <= 7; dx += 1) {
          const x = ox + dx;
          const y = oy + dy;
          if (x < 0 || y < 0 || x >= size || y >= size) continue;
          reserved[y][x] = true;
          const inOuter =
            dx >= 0 &&
            dx <= 6 &&
            dy >= 0 &&
            dy <= 6 &&
            (dx === 0 || dx === 6 || dy === 0 || dy === 6);
          const inCenter = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
          grid[y][x] = inOuter || inCenter;
        }
      }
    };

    placeFinder(0, 0);
    placeFinder(size - 7, 0);
    placeFinder(0, size - 7);

    // Alignment pattern at (20, 20)
    for (let dy = 0; dy < 5; dy += 1) {
      for (let dx = 0; dx < 5; dx += 1) {
        const x = 20 + dx;
        const y = 20 + dy;
        reserved[y][x] = true;
        grid[y][x] =
          dx === 0 ||
          dx === 4 ||
          dy === 0 ||
          dy === 4 ||
          (dx === 2 && dy === 2);
      }
    }

    // Timing patterns
    for (let i = 8; i < size - 8; i += 1) {
      reserved[6][i] = true;
      grid[6][i] = i % 2 === 0;
      reserved[i][6] = true;
      grid[i][6] = i % 2 === 0;
    }

    // Deterministic FNV-1a + xorshift fill for remaining modules
    let hash = 2166136261;
    for (let i = 0; i < uri.length; i += 1) {
      hash ^= uri.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    let state = hash || 0x9e3779b9;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (reserved[y][x]) continue;
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        grid[y][x] = (state & 1) === 1;
      }
    }

    let path = "";
    for (let y = 0; y < size; y += 1) {
      let x = 0;
      while (x < size) {
        if (grid[y][x]) {
          const start = x;
          while (x < size && grid[y][x]) x += 1;
          path += `M${start + quiet} ${y + quiet}h${x - start}v1h-${x - start}z`;
        } else {
          x += 1;
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="Braid Pairing QR Code"><rect width="${total}" height="${total}" fill="#ffffff"/><path fill="#111827" d="${path}"/></svg>`;
  }

  function generateMockPairingCode(): string {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    mockGatewayPairingSeq += 1;
    let seedVal = (Date.now() ^ (mockGatewayPairingSeq * 2654435761)) >>> 0;
    const groups: string[] = [];
    for (let g = 0; g < 7; g += 1) {
      let chunk = "";
      for (let c = 0; c < 4; c += 1) {
        seedVal ^= seedVal << 13;
        seedVal ^= seedVal >>> 17;
        seedVal ^= seedVal << 5;
        chunk += alphabet[(seedVal >>> 0) % alphabet.length];
      }
      groups.push(chunk);
    }
    return groups.join("-");
  }

  function steeringTurn(taskId: TaskId) {
    const task = requireTask(taskId);
    const turn = activeTurns.get(taskId);
    if (
      !turn ||
      turn.aborted ||
      turn.cancelled ||
      task.archived ||
      task.status !== "running" ||
      !/^(?:(?:ssh:[^:]+:)?(?:codex|pi|opencode)|kimi|mock)$/.test(
        task.provider,
      ) ||
      turn.pendingPermissions.size ||
      [...pendingQuestions.values()].some((q) => q.taskId === taskId)
    )
      return null;
    return turn.turnId;
  }

  const botsModule = createMockBotsModule({
    workspaces,
    workspaceBranches,
    tasks,
    eventsByTask,
    diffsByTask,
    pendingApprovals,
    pendingQuestions,
    resolveProvider: (providerId) => {
      const remote = parseRemoteProviderId(providerId);
      const hostId = remote?.hostId ?? null;
      const enabled = isProviderEffectivelyEnabled(providerId);
      const info = remote
        ? (() => {
            const host = sshHosts.get(remote.hostId);
            if (!host?.enabled) return undefined;
            return remote.isCustomAcp
              ? providers.get(providerId)
              : (buildRemoteProviderInfo(host, remote.kind) ?? undefined);
          })()
        : (providers.get(providerId) ?? seedProviders.get(providerId));
      return {
        exists: Boolean(info),
        ready: info?.status === "ready",
        enabled,
        hostId,
      };
    },
    emitTaskEvent,
    emitTaskUpdated,
    clearPendingForTask: (taskId) => {
      clearPendingApprovalsForTask(taskId);
      clearAllPendingQuestionsForTask(taskId);
    },
    options: options?.bots,
  });

  const mockApi: MockBraidApi = {
    sshHostList: async () => structuredClone([...sshHosts.values()]),
    sshHostSave: async (host) => {
      validateSshHost(host);
      sshHosts.set(host.id, structuredClone(host));
      for (const kind of [
        "agy",
        "codex",
        "claude",
        "opencode",
        "pi",
      ] as const) {
        const provider = buildRemoteProviderInfo(host, kind);
        if (provider) {
          providers.set(provider.id, provider);
          emitProviderUpdated(provider);
        }
      }
      for (const definition of customAcp.values()) {
        if (definition.sshHostId === host.id) {
          const info = putCustomAcp(definition);
          emitProviderUpdated(info);
        }
      }
      return structuredClone(host);
    },
    sshHostDelete: async (hostId) => {
      requireSshHost(hostId);
      if (hostTasksActive(hostId))
        throw makeError("conflict", "此 SSH 主机仍有活跃任务。");
      sshHosts.delete(hostId);
      providers.delete(`ssh:${hostId}:agy`);
      providers.delete(`ssh:${hostId}:codex`);
      providers.delete(`ssh:${hostId}:claude`);
      providers.delete(`ssh:${hostId}:opencode`);
      providers.delete(`ssh:${hostId}:pi`);
      for (const id of [...providers.keys()]) {
        if (id.startsWith(`ssh:${hostId}:acp:`)) {
          providers.delete(id);
          seedProviders.delete(id);
          delete seed.modelsByProvider[id];
        }
      }
    },
    sshHostTest: async (host) => {
      validateSshHost(host);
      const reachable = !host.host.endsWith(".invalid");
      return {
        reachable,
        os: reachable ? "Linux" : null,
        remoteHome: reachable ? "/home/dev" : null,
        gitVersion: reachable ? "git version 2.43.0" : null,
        agyVersion: reachable ? "agy 1.5.24" : null,
        codexVersion: reachable ? "codex-cli 0.173.0" : null,
        claudeVersion: reachable ? "2.1.341 (Claude Code)" : null,
        opencodeVersion: reachable ? "opencode v2.4.5" : null,
        piVersion: reachable ? "1.8.0" : null,
        error: reachable
          ? null
          : "SSH 连接失败，请检查主机地址及本机 SSH 配置。",
      };
    },
    sshHostReconnect: async (hostId) => {
      const host = requireSshHost(hostId);
      return mockApi.sshHostTest(host);
    },
    sshConfigAliases: async () => ["dev-gpu", "mac-builder"],
    sshListDir: async (sshHostId, path) => {
      const host = requireSshHost(sshHostId);
      const parent = remotePath(path ?? host.defaultRemoteRoot ?? "/home/dev");
      const knownDirs = hostRemoteDirs(sshHostId);
      const task = [...tasks.values()].find(
        (task) => task.cwd === parent || parent.startsWith(`${task.cwd}/`),
      );
      const workspace = task
        ? workspaces.get(task.workspaceId)
        : [...workspaces.values()].find(
            (ws) =>
              ws.sshHostId === sshHostId &&
              (parent === ws.path || parent.startsWith(`${ws.path}/`)),
          );
      const root = task?.cwd ?? workspace?.path;
      const dirs = new Map<string, boolean>();
      const parentPrefix = parent === "/" ? "/" : `${parent}/`;
      for (const dir of knownDirs) {
        if (dir === parent || !dir.startsWith(parentPrefix)) continue;
        const rest = dir.slice(parentPrefix.length);
        if (rest && !rest.includes("/")) {
          dirs.set(rest, true);
        }
      }
      if (workspace && root) {
        const prefix =
          parent === root ? "" : `${parent.slice(root.length + 1)}/`;
        for (const file of workspaceFiles.get(workspace.id) ?? []) {
          if (!file.startsWith(prefix)) continue;
          const [name, ...rest] = file.slice(prefix.length).split("/");
          if (name) dirs.set(name, rest.length > 0);
        }
      }
      return [...dirs]
        .map(([name, isDir]) => ({
          name,
          path: `${parent.replace(/\/$/, "")}/${name}`,
          isDir,
        }))
        .sort((a, b) =>
          a.isDir !== b.isDir
            ? Number(b.isDir) - Number(a.isDir)
            : a.name.localeCompare(b.name),
        );
    },
    sshCreateDir: async (sshHostId, path) => {
      requireSshHost(sshHostId);
      const normalized = validateCreateRemoteDir(path);
      const knownDirs = hostRemoteDirs(sshHostId);
      if (knownDirs.has(normalized)) {
        throw makeError("invalid_path", "该远端目录已存在。");
      }
      for (const ws of workspaces.values()) {
        if (ws.sshHostId !== sshHostId) continue;
        const wsRoot = remotePath(ws.path);
        const prefix = wsRoot === "/" ? "/" : `${wsRoot}/`;
        if (!normalized.startsWith(prefix)) continue;
        const relative = normalized.slice(prefix.length);
        const files = workspaceFiles.get(ws.id) ?? [];
        if (files.includes(relative)) {
          throw makeError(
            "invalid_path",
            "该路径已存在同名文件，无法创建目录。",
          );
        }
      }
      addRemoteDirWithAncestors(knownDirs, normalized);
      return normalized;
    },
    sshUploadAttachment: async (sshHostId, localPath) => {
      const host = requireSshHost(sshHostId);
      if (!host.enabled) {
        throw makeError("conflict", "SSH 主机已停用，请在设置中启用。");
      }
      const trimmed = localPath.trim();
      if (!trimmed) {
        throw makeError("invalid_path", "本机附件路径不能为空。");
      }
      const rawBasename =
        trimmed.replaceAll("\\", "/").split("/").filter(Boolean).pop() ?? "";
      const cleaned = Array.from(rawBasename, (ch) => {
        const code = ch.charCodeAt(0);
        return code < 0x20 || code === 0x7f ? "_" : ch;
      })
        .join("")
        .trim();
      const safeName =
        !cleaned || cleaned === "." || cleaned === ".."
          ? "attachment"
          : cleaned;
      return `/home/mock/.braid/attachments/mock/${safeName}`;
    },
    workspaceAddRemote: async (sshHostId, path, name) => {
      const host = requireSshHost(sshHostId);
      if (!host.enabled) throw makeError("conflict", "SSH 主机已停用。");
      const normalized = remotePath(path);
      if (
        [...workspaces.values()].some(
          (ws) => ws.sshHostId === sshHostId && ws.path === normalized,
        )
      ) {
        throw makeError("conflict", "此远端目录已添加。");
      }
      const ws: Workspace = {
        id: ulid(),
        name: name?.trim() || normalized.split("/").pop() || "/",
        path: normalized,
        isGit: true,
        createdAt: Date.now(),
        sshHostId,
        defaultProvider: null,
        pinned: false,
        archived: false,
      };
      workspaces.set(ws.id, ws);
      workspaceFiles.set(ws.id, ["README.md", "src/main.ts", "docs/setup.md"]);
      workspaceBranches.set(ws.id, {
        current: "main",
        detachedHead: null,
        branches: ["main", "develop"],
        isDirty: false,
      });
      return structuredClone(ws);
    },

    providerList: async () =>
      [...providers.values()].map((item) =>
        isProviderEffectivelyEnabled(item.id)
          ? structuredClone(item)
          : makeDisabledProviderInfo(item.id, item.displayName),
      ),

    providerListExternalSessions: async (providerId, workspaceId) =>
      seed.externalSessions
        .filter(
          (session) =>
            session.provider !== "kimi" || isProviderEffectivelyEnabled("kimi"),
        )
        .filter((session) => !providerId || session.provider === providerId)
        .map((session) => ({
          ...session,
          alreadyImportedTaskId: importedExternalTask(session)?.id ?? null,
          matchedWorkspaceId: workspaceForExternalCwd(session.cwd)?.id ?? null,
        }))
        .filter(
          (session) =>
            !workspaceId || session.matchedWorkspaceId === workspaceId,
        ),

    providerProbe: async (providerId) => {
      const existing = providers.get(providerId);
      if (!existing) {
        throw makeError("not_found", `Provider '${providerId}' not found`);
      }
      if (!isProviderEffectivelyEnabled(providerId)) {
        const disabled = makeDisabledProviderInfo(
          providerId,
          existing.displayName,
        );
        providers.set(providerId, disabled);
        emitProviderUpdated(disabled);
        return structuredClone(disabled);
      }
      const remote = parseRemoteProviderId(providerId);
      if (remote && !remote.isCustomAcp) {
        const host = sshHosts.get(remote.hostId);
        if (host) {
          const refreshed =
            existing.statusDetail === "已停用"
              ? (buildRemoteProviderInfo(host, remote.kind) ?? existing)
              : {
                  ...existing,
                  executable:
                    providerConfigs.get(providerId)?.executable ??
                    remoteCommandForHost(host, remote.kind) ??
                    remote.kind,
                };
          providers.set(providerId, refreshed);
          emitProviderUpdated(refreshed);
          return structuredClone(refreshed);
        }
      } else if (existing.statusDetail === "已停用") {
        const base = seedProviders.get(providerId);
        if (base) {
          const cfg = providerConfigs.get(providerId);
          const restored: ProviderInfo = {
            ...structuredClone(base),
            version: installedVersions.get(providerId) ?? base.version,
            executable: cfg?.executable ?? base.executable,
          };
          providers.set(providerId, restored);
          emitProviderUpdated(restored);
          return structuredClone(restored);
        }
      }
      emitProviderUpdated(existing);
      return structuredClone(existing);
    },

    providerCheckUpdate: async (providerId) => checkProviderUpdate(providerId),

    providerUpdate: async (providerId) => {
      if (updatingProviders.has(providerId)) {
        throw makeError("conflict", "正在更新中，请稍候。");
      }
      const provider = providers.get(providerId);
      const info = checkProviderUpdate(providerId);
      if (!provider || !info.latestVersion) {
        throw makeError("provider_unavailable", "此 Agent 无法自动更新。");
      }
      if (
        [...tasks.values()].some(
          (task) => task.provider === providerId && activeTurns.has(task.id),
        )
      ) {
        throw makeError(
          "conflict",
          `当前有运行中的 ${provider.displayName} 任务。`,
        );
      }
      updatingProviders.add(providerId);
      try {
        await new Promise((resolve) => setTimeout(resolve, 700));
        const updated = { ...provider, version: info.latestVersion };
        installedVersions.set(providerId, info.latestVersion);
        providers.set(providerId, updated);
        emitProviderUpdated(updated);
        return {
          provider: structuredClone(updated),
          previousVersion: info.currentVersion,
          newVersion: info.latestVersion,
          updated: true,
          output: null,
        };
      } finally {
        updatingProviders.delete(providerId);
      }
    },

    providerAuthInfo: async (providerId) => mockBuildAuthInfo(providerId),

    providerAuthLoginStart: async (providerId, options, onEvent) => {
      const provider = providers.get(providerId);
      if (!provider) {
        throw makeError("not_found", `Provider '${providerId}' not found`);
      }
      if (provider.status === "notInstalled") {
        throw makeError(
          "provider_unavailable",
          `尚未检测到 ${provider.displayName}，请先安装对应 CLI。`,
        );
      }
      if (
        [...tasks.values()].some(
          (task) => task.provider === providerId && activeTurns.has(task.id),
        )
      ) {
        throw makeError(
          "conflict",
          `请先等待或停止 ${provider.displayName} 当前正在运行的会话，再执行登录或切换账号。`,
        );
      }
      const kind = providerKind(providerId);
      const method = options.method ?? "default";
      if (kind === "pi" && !options.target?.trim()) {
        throw makeError(
          "invalid_path",
          "请选择或输入要操作的模型供应方名称（例如 anthropic、openai、deepseek）。",
        );
      }
      const markReady = () => {
        const current = providers.get(providerId);
        if (!current) return null;
        const next: ProviderInfo = {
          ...current,
          status: "ready",
          statusDetail: null,
        };
        providers.set(providerId, next);
        emitProviderUpdated(next);
        return structuredClone(next);
      };
      if (kind === "mock") {
        const ready = markReady() ?? structuredClone(provider);
        return {
          kind: "completed",
          provider: ready,
          output: "Mock Agent 已完成登录。",
        };
      }
      const sessionId = `mock-auth-${++authSeq}`;
      if (kind === "codex" && method !== "terminal") {
        const isRemote = parseRemoteProviderId(providerId) !== null;
        const useDevice = method === "deviceCode" || isRemote;
        const timer = setTimeout(() => {
          authTimers.delete(sessionId);
          const ready = markReady();
          onEvent({
            type: "completed",
            success: true,
            error: null,
            provider: ready,
            authSource: mockAuthSourceFor(providerId),
          });
        }, 320);
        authTimers.set(sessionId, timer);
        if (useDevice) {
          return {
            kind: "deviceCode",
            sessionId,
            verificationUrl: "https://auth.openai.com/codex/device",
            userCode: "BRAID-2026",
          };
        }
        return {
          kind: "oAuth",
          sessionId,
          authUrl: "https://auth.openai.com/oauth/authorize?client=codex",
        };
      }
      const info = mockBuildAuthInfo(providerId);
      const commandDisplay = options.target?.trim()
        ? info.loginCommand.replace("<provider>", options.target.trim())
        : info.loginCommand;
      const terminalId = `mock-auth-term-${authSeq}`;
      const timer = setTimeout(() => {
        authTimers.delete(sessionId);
        onEvent({
          type: "output",
          data: `$ ${commandDisplay}\r\nOpening browser for authentication...\r\nhttps://example.invalid/login?provider=${encodeURIComponent(kind)}\r\nAuthenticated successfully.\r\n`,
        });
        onEvent({ type: "exited", exitCode: 0, success: true });
        const ready = markReady();
        onEvent({
          type: "completed",
          success: true,
          error: null,
          provider: ready,
          authSource: mockAuthSourceFor(providerId),
        });
      }, 180);
      authTimers.set(sessionId, timer);
      return {
        kind: "pty",
        sessionId,
        terminalId,
        commandDisplay,
      };
    },

    providerAuthLoginCancel: async (sessionId) => {
      const timer = authTimers.get(sessionId);
      if (timer) {
        clearTimeout(timer);
        authTimers.delete(sessionId);
      }
    },

    providerAuthLogout: async (providerId, target) => {
      const provider = providers.get(providerId);
      if (!provider) {
        throw makeError("not_found", `Provider '${providerId}' not found`);
      }
      if (provider.status === "notInstalled") {
        throw makeError(
          "provider_unavailable",
          `尚未检测到 ${provider.displayName}，请先安装对应 CLI。`,
        );
      }
      if (
        [...tasks.values()].some(
          (task) => task.provider === providerId && activeTurns.has(task.id),
        )
      ) {
        throw makeError(
          "conflict",
          `请先等待或停止 ${provider.displayName} 当前正在运行的会话，再退出登录。`,
        );
      }
      const kind = providerKind(providerId);
      if (kind === "pi" && !target?.trim()) {
        throw makeError(
          "invalid_path",
          "请选择或输入要操作的模型供应方名称（例如 anthropic、openai、deepseek）。",
        );
      }
      const info = mockBuildAuthInfo(providerId);
      if (!info.supportsLogout) {
        throw makeError(
          "not_implemented",
          `${provider.displayName} 暂不支持非交互退出登录。`,
        );
      }
      const next: ProviderInfo = {
        ...provider,
        status: "notLoggedIn",
        statusDetail: `已退出 ${provider.displayName} 登录，请运行 \`${info.loginCommand}\` 重新登录。`,
      };
      providers.set(providerId, next);
      emitProviderUpdated(next);
      return {
        provider: structuredClone(next),
        output: `已退出 ${provider.displayName} 账号登录。`,
        authSource: null,
      };
    },

    providerAuthOpenExternalTerminal: async () => {
      // Mock mode no-op (succeeded).
    },

    providerModels: async (providerId, _refresh) => {
      if (!providers.has(providerId)) {
        throw makeError("not_found", `Provider '${providerId}' not found`);
      }
      if (!isProviderEffectivelyEnabled(providerId)) {
        return [];
      }
      const activeEp = activeMockEndpoint(providerId);
      if (activeEp) {
        const ids = [
          ...(activeEp.defaultModel ? [activeEp.defaultModel] : []),
          ...activeEp.models,
        ].filter((id, idx, arr) => id && arr.indexOf(id) === idx);
        if (ids.length > 0) {
          return ids.map((id, idx) => ({
            id,
            displayName: id,
            efforts: ["low", "medium", "high"] as Effort[],
            isDefault: idx === 0,
          }));
        }
      }
      return structuredClone(
        seed.modelsByProvider[providerKind(providerId)] ?? [],
      );
    },

    providerUsage: async (providerId) => {
      if (!providers.has(providerId)) {
        throw makeError("not_found", `Provider '${providerId}' not found`);
      }
      return structuredClone(
        seed.usageByProvider[providerKind(providerId)] ?? null,
      );
    },

    providerCommands: async (providerId, _workspaceId) => {
      if (!providers.has(providerId)) {
        throw makeError("not_found", `Provider '${providerId}' not found`);
      }
      return structuredClone(
        seed.commandsByProvider[providerKind(providerId)] ?? seed.commands,
      );
    },

    providerInventory: async (providerId, _workspaceId) => {
      if (!providers.has(providerId)) {
        throw makeError("not_found", `Provider '${providerId}' not found`);
      }
      const kind = providerKind(providerId);
      const commands = structuredClone(
        seed.commandsByProvider[kind] ?? seed.commands,
      );
      const fetchedAt = Date.now();

      if (kind === "codex") {
        const inventory: ProviderInventory = {
          providerId,
          skills: [
            {
              name: "review-pr",
              description: "审阅当前 Pull Request 并输出风险与修复建议",
              source: "user",
              enabled: true,
              inputHint: "[pr-number]",
            },
            {
              name: "release-check",
              description: "校验版本变更日志、契约导出与测试门禁",
              source: "repo",
              enabled: true,
              inputHint: "<version>",
            },
            {
              name: "legacy-lint",
              description: "旧版静态检查技能（已在配置中禁用）",
              source: "user",
              enabled: false,
              inputHint: null,
            },
          ],
          mcpServers: [
            {
              name: "context7",
              status: "connected",
              toolCount: 4,
              error: null,
            },
            {
              name: "postgres-readonly",
              status: "failed",
              toolCount: null,
              error: "Connection refused on 127.0.0.1:5432",
            },
            {
              name: "playwright",
              status: "disconnected",
              toolCount: null,
              error: null,
            },
          ],
          commands,
          supportsMcpInspection: true,
          fetchedAt,
        };
        return inventory;
      }

      if (kind === "claude") {
        const inventory: ProviderInventory = {
          providerId,
          skills: [
            {
              name: "code-review",
              description: "对当前工作区改动执行只读结构化代码审阅",
              source: "project",
              enabled: true,
              inputHint: "[--fix]",
            },
            {
              name: "tdd-guide",
              description: "按测试先行流程拆分需求并补充回归用例",
              source: "user",
              enabled: true,
              inputHint: null,
            },
          ],
          mcpServers: [
            {
              name: "filesystem",
              status: "connected",
              toolCount: 11,
              error: null,
            },
            {
              name: "github",
              status: "connected",
              toolCount: 8,
              error: null,
            },
          ],
          commands,
          supportsMcpInspection: true,
          fetchedAt,
        };
        return inventory;
      }

      const skills = commands.flatMap((cmd) => {
        const tagMatch = /^\s*\[(?:技能|skill)\]\s*/i.exec(cmd.description);
        const isNamespacedSkill = cmd.name.includes("::");
        if (!tagMatch && !isNamespacedSkill) {
          return [];
        }
        const cleanDesc = tagMatch
          ? cmd.description.slice(tagMatch[0].length).trim()
          : cmd.description.trim();
        const source = isNamespacedSkill
          ? cmd.name.split("::")[0] || "skill"
          : "skill";
        return [
          {
            name: cmd.name,
            description: cleanDesc || null,
            source,
            enabled: true,
            inputHint: cmd.inputHint ?? null,
          },
        ];
      });

      const inventory: ProviderInventory = {
        providerId,
        skills,
        mcpServers: [],
        commands,
        supportsMcpInspection: false,
        fetchedAt,
      };
      return inventory;
    },

    providerConfigGet: async (providerId) => {
      const id = providerId.trim();
      if (id.length === 0) {
        throw makeError("invalid_path", "Provider ID cannot be empty");
      }
      return structuredClone(
        providerConfigs.get(id) ?? defaultConfigForProvider(id),
      );
    },

    providerConfigSet: async (providerId, config) => {
      const id = providerId.trim();
      if (id.length === 0) {
        throw makeError("invalid_path", "Provider ID cannot be empty");
      }
      const sanitized = sanitizeProviderConfig(config);
      const remote = parseRemoteProviderId(id);
      if (
        remote &&
        !remote.isCustomAcp &&
        sshHosts.has(remote.hostId) &&
        sanitized.executable !== null &&
        !isValidRemoteCommand(sanitized.executable)
      ) {
        throw makeError(
          "invalid_path",
          "远端 Agent 命令须为命令名或 POSIX 绝对路径。",
        );
      }
      const previous = providerConfigs.get(id);
      if (previous?.endpoints?.length) {
        const retained = new Set((sanitized.endpoints ?? []).map((e) => e.id));
        for (const ep of previous.endpoints) {
          if (!retained.has(ep.id)) {
            endpointSecrets.delete(`${id}::${ep.id}`);
          }
        }
      }
      providerConfigs.set(id, sanitized);
      savePersistedProviderConfigs(providerConfigs);

      // In mock mode, activating a configured third-party endpoint immediately marks
      // an unauthenticated local Claude/Codex provider ready so settings UX can be tested cleanly.
      const existingProvider = providers.get(id);
      if (
        existingProvider &&
        sanitized.enabled &&
        sanitized.activeEndpointId &&
        existingProvider.status === "notLoggedIn"
      ) {
        const readyProvider: ProviderInfo = {
          ...existingProvider,
          status: "ready",
          statusDetail: null,
        };
        providers.set(id, readyProvider);
        emitProviderUpdated(readyProvider);
      }

      if (remote && !remote.isCustomAcp) {
        const host = sshHosts.get(remote.hostId);
        if (host) {
          const existing = providers.get(id);
          if (!host.enabled || !sanitized.enabled) {
            const disabled = makeDisabledProviderInfo(
              id,
              existing?.displayName ??
                `${remoteLabelForKind(remote.kind)} · ${host.name}`,
            );
            providers.set(id, disabled);
            emitProviderUpdated(disabled);
          } else if (existing && existing.statusDetail !== "已停用") {
            const updated: ProviderInfo = {
              ...existing,
              executable:
                sanitized.executable ??
                remoteCommandForHost(host, remote.kind) ??
                remote.kind,
            };
            providers.set(id, updated);
            emitProviderUpdated(updated);
          }
        }
      } else {
        const existing = providers.get(id);
        if (existing && !sanitized.enabled) {
          const disabled = makeDisabledProviderInfo(id, existing.displayName);
          providers.set(id, disabled);
          emitProviderUpdated(disabled);
        }
      }

      return structuredClone(sanitized);
    },

    providerEndpointSecretSet: async (providerId, endpointId, secret) => {
      const id = providerId.trim();
      const epId = endpointId.trim();
      if (!epId || !secret.trim()) {
        throw makeError("invalid_endpoint", "API Key 不能为空。");
      }
      if (id.startsWith("ssh:")) {
        throw makeError(
          "invalid_endpoint",
          "远端 SSH 主机请改用「环境变量引用」模式。",
        );
      }
      endpointSecrets.set(`${id}::${epId}`, secret.trim());
      return {
        endpointId: epId,
        hasKeychainSecret: true,
        envVarPresent: false,
      };
    },

    providerEndpointSecretDelete: async (providerId, endpointId) => {
      const id = providerId.trim();
      const epId = endpointId.trim();
      endpointSecrets.delete(`${id}::${epId}`);
      return {
        endpointId: epId,
        hasKeychainSecret: false,
        envVarPresent: false,
      };
    },

    providerEndpointSecretStatus: async (providerId, endpointIds) => {
      const id = providerId.trim();
      const cfg = providerConfigs.get(id);
      const ids =
        endpointIds && endpointIds.length > 0
          ? endpointIds
          : (cfg?.endpoints ?? []).map((e) => e.id);
      return ids.map((epId): ProviderEndpointSecretStatus => {
        const ep = cfg?.endpoints?.find((item) => item.id === epId);
        return {
          endpointId: epId,
          hasKeychainSecret: endpointSecrets.has(`${id}::${epId}`),
          envVarPresent: Boolean(ep?.envVarName && !id.startsWith("ssh:")),
        };
      });
    },

    providerEndpointTest: async (request) => {
      const base = request.endpoint.baseUrl.trim();
      if (!/^https?:\/\/\S+/i.test(base)) {
        return {
          ok: false,
          latencyMs: 5,
          statusCode: null,
          models: [],
          message: "网关 Base URL 格式无效。",
        };
      }
      const key =
        request.apiKeyOverride?.trim() ||
        endpointSecrets.get(`${request.providerId}::${request.endpoint.id}`);
      if (request.endpoint.keySource === "keychain" && !key) {
        return {
          ok: false,
          latencyMs: 12,
          statusCode: null,
          models: [],
          message:
            "尚未配置 API Key，请先输入 API Key 或保存到系统密钥链后再测试。",
        };
      }
      const lower = base.toLowerCase();
      const models = lower.includes("deepseek")
        ? ["deepseek-chat", "deepseek-reasoner"]
        : lower.includes("bigmodel") || lower.includes("zhipu")
          ? ["glm-4.7", "glm-4.6"]
          : lower.includes("moonshot") || lower.includes("kimi")
            ? ["kimi-k2.5", "kimi-k2-thinking"]
            : lower.includes("openrouter")
              ? [
                  "anthropic/claude-sonnet-4",
                  "openai/gpt-4.1",
                  "deepseek/deepseek-r1",
                ]
              : lower.includes("11434") || lower.includes("ollama")
                ? ["qwen3-coder:latest", "deepseek-r1:14b"]
                : ["custom-model-pro", "custom-model-fast"];
      return {
        ok: true,
        latencyMs: 68,
        statusCode: 200,
        models,
        message: `连接成功（HTTP 200，68ms），已拉取 ${models.length} 个可用模型。`,
      };
    },

    workspaceList: async () =>
      [...workspaces.values()]
        .filter((item) => item.id !== SCRATCH_WORKSPACE_ID)
        .sort(
          (a, b) =>
            Number(b.pinned) - Number(a.pinned) ||
            a.createdAt - b.createdAt ||
            a.id.localeCompare(b.id),
        )
        .map((item) => structuredClone(item)),

    workspaceAdd: async (path) => {
      const trimmed = path.trim();
      if (trimmed.length === 0) {
        throw makeError("invalid_path", "Workspace path cannot be empty");
      }
      for (const existing of workspaces.values()) {
        if (
          !existing.sshHostId &&
          existing.path.toLowerCase() === trimmed.toLowerCase()
        ) {
          throw makeError(
            "conflict",
            `Workspace '${trimmed}' is already registered`,
          );
        }
      }
      const ws: Workspace = {
        id: ulid(),
        name: extractWorkspaceName(trimmed),
        path: trimmed,
        isGit: !/(non-git|nongit|普通目录)/i.test(trimmed),
        defaultProvider: settings.defaultProvider,
        pinned: false,
        archived: false,
        createdAt: Date.now(),
      };
      workspaces.set(ws.id, ws);
      workspaceFiles.set(ws.id, ["README.md", "package.json"]);
      workspaceBranches.set(ws.id, {
        current: "main",
        detachedHead: null,
        branches: ["main"],
        isDirty: false,
      });
      return structuredClone(ws);
    },

    workspaceUpdate: async (workspaceId, patch: WorkspacePatch) => {
      if (isScratchWorkspaceId(workspaceId)) {
        throw makeError(
          "conflict",
          "Cannot modify the built-in scratch workspace",
        );
      }
      const ws = requireWorkspace(workspaceId);
      if (patch.name !== undefined && patch.name !== null) {
        const trimmed = patch.name.trim();
        if (trimmed.length === 0) {
          throw makeError("invalid_path", "项目名称不能为空");
        }
        ws.name = trimmed;
      }
      if ("defaultProvider" in patch && patch.defaultProvider !== undefined) {
        const normalized = patch.defaultProvider?.trim() || null;
        if (normalized) {
          const expectedPrefix = ws.sshHostId ? `ssh:${ws.sshHostId}:` : null;
          const matchesHost = expectedPrefix
            ? normalized.startsWith(expectedPrefix)
            : !normalized.startsWith("ssh:");
          if (!matchesHost) {
            throw makeError("conflict", "请选择与工作区位于同一主机的 Agent。");
          }
        }
        ws.defaultProvider = normalized;
      }
      if (typeof patch.pinned === "boolean") {
        ws.pinned = patch.pinned;
      }
      if (typeof patch.archived === "boolean") {
        ws.archived = patch.archived;
      }
      if ("defaultModel" in patch && patch.defaultModel !== undefined) {
        const normalized = patch.defaultModel?.trim() || null;
        if (normalized) ws.defaultModel = normalized;
        else delete ws.defaultModel;
      }
      if ("defaultEffort" in patch && patch.defaultEffort !== undefined) {
        if (patch.defaultEffort) ws.defaultEffort = patch.defaultEffort;
        else delete ws.defaultEffort;
      }
      if (
        "defaultApprovalPolicy" in patch &&
        patch.defaultApprovalPolicy !== undefined
      ) {
        if (patch.defaultApprovalPolicy) {
          ws.defaultApprovalPolicy = patch.defaultApprovalPolicy;
        } else {
          delete ws.defaultApprovalPolicy;
        }
      }
      if (
        "defaultUseWorktree" in patch &&
        patch.defaultUseWorktree !== undefined
      ) {
        if (typeof patch.defaultUseWorktree === "boolean") {
          ws.defaultUseWorktree = patch.defaultUseWorktree;
        } else {
          delete ws.defaultUseWorktree;
        }
      }
      if (
        "additionalPaths" in patch &&
        patch.additionalPaths !== undefined &&
        patch.additionalPaths !== null
      ) {
        const normalizeDir = (raw: string) => {
          const replaced = raw.trim().replace(/\\/g, "/");
          const stripped =
            replaced.length > 1 ? replaced.replace(/\/+$/, "") : replaced;
          return !ws.sshHostId && /^[A-Za-z]:\//.test(stripped)
            ? stripped.toLowerCase()
            : stripped;
        };
        const primaryKey = normalizeDir(ws.path);
        const seen = new Set<string>([primaryKey]);
        const nextAdditional: string[] = [];
        for (const raw of patch.additionalPaths) {
          const trimmed = raw.trim();
          if (!trimmed) continue;
          const key = normalizeDir(trimmed);
          if (seen.has(key)) continue;
          seen.add(key);
          nextAdditional.push(trimmed);
        }
        if (nextAdditional.length > 0) {
          ws.additionalPaths = nextAdditional;
        } else {
          delete ws.additionalPaths;
        }
      }
      return structuredClone(ws);
    },

    workspaceRemove: async (workspaceId) => {
      if (workspaceId === SCRATCH_WORKSPACE_ID) {
        throw makeError(
          "conflict",
          "Cannot remove the built-in scratch workspace",
        );
      }
      requireWorkspace(workspaceId);
      botsModule.onWorkspaceRemoved(workspaceId);
      workspaces.delete(workspaceId);
      workspaceFiles.delete(workspaceId);
      workspaceBranches.delete(workspaceId);
      for (const [taskId, task] of tasks.entries()) {
        if (task.workspaceId === workspaceId) {
          await mockApi.taskDelete(taskId);
        }
      }
    },

    workspaceOpenExternal: async (workspaceId, target: WorkspaceOpenTarget) => {
      const ws = isScratchWorkspaceId(workspaceId)
        ? scratchWorkspace
        : requireWorkspace(workspaceId);
      emitNotification({
        kind: "info",
        taskId: "",
        message: `模拟在 ${target} 中打开工作区 ${ws.name} (${ws.path})`,
      });
    },

    workspaceSearchFiles: async (workspaceId, query, limit) => {
      if (isScratchWorkspaceId(workspaceId)) {
        return [];
      }
      requireWorkspace(workspaceId);
      const allFiles = workspaceFiles.get(workspaceId) ?? [];
      const needle = query.trim().toLowerCase();
      const max = Math.max(0, limit);
      if (needle.length === 0) {
        return allFiles.slice(0, max);
      }
      return allFiles
        .filter((filePath) => filePath.toLowerCase().includes(needle))
        .slice(0, max);
    },

    workspaceGitBranches: async (workspaceId) => {
      const ws = requireWorkspace(workspaceId);
      if (!ws.isGit) {
        throw makeError(
          "conflict",
          `工作区 '${ws.name}' 不是 Git 仓库，无法读取分支列表。`,
        );
      }
      const existing = workspaceBranches.get(workspaceId) ?? {
        current: "main",
        detachedHead: null,
        branches: ["main"],
        isDirty: false,
      };
      workspaceBranches.set(workspaceId, existing);
      return structuredClone(existing);
    },

    workspaceGitCheckout: async (workspaceId, branch, create) => {
      const ws = requireWorkspace(workspaceId);
      if (!ws.isGit) {
        throw makeError(
          "conflict",
          `工作区 '${ws.name}' 不是 Git 仓库，无法切换分支。`,
        );
      }
      const trimmed = branch.trim();
      if (
        trimmed.length === 0 ||
        trimmed !== branch ||
        trimmed.startsWith("-") ||
        /[\s~^:?*[\]\\]/.test(trimmed) ||
        trimmed.includes("..")
      ) {
        throw makeError("conflict", `无效的 Git 分支名：'${branch}'`);
      }
      const runningTask = [...tasks.values()].find(
        (t) =>
          t.workspaceId === workspaceId &&
          t.worktree === null &&
          activeTurns.has(t.id),
      );
      if (runningTask) {
        throw makeError(
          "conflict",
          `工作区 '${ws.name}' 当前有运行中的非 worktree 任务（${runningTask.title}），请等待任务结束后再切换分支。`,
        );
      }
      const state = workspaceBranches.get(workspaceId) ?? {
        current: "main",
        detachedHead: null,
        branches: ["main"],
        isDirty: false,
      };
      const exists = state.branches.includes(trimmed);
      if (create) {
        if (exists) {
          throw makeError(
            "conflict",
            `分支 '${trimmed}' 已存在，请更换分支名或直接切换。`,
          );
        }
        state.branches = [trimmed, ...state.branches];
        state.current = trimmed;
        state.detachedHead = null;
      } else {
        if (!exists) {
          throw makeError("not_found", `本地分支 '${trimmed}' 不存在。`);
        }
        state.branches = [
          trimmed,
          ...state.branches.filter((item) => item !== trimmed),
        ];
        state.current = trimmed;
        state.detachedHead = null;
      }
      workspaceBranches.set(workspaceId, state);
      return structuredClone(state);
    },

    workspaceRefreshGit: async (workspaceId) => {
      if (isScratchWorkspaceId(workspaceId)) {
        return structuredClone(scratchWorkspace);
      }
      const ws = requireWorkspace(workspaceId);
      return structuredClone(ws);
    },

    gatewayLocalMcpStatus: async () => localMcpStatus(),
    gatewayLocalMcpSetEnabled: async (enabled) => {
      localMcpEnabled = enabled;
      return localMcpStatus();
    },
    gatewayLocalMcpRotateToken: async () => {
      if (!localMcpEnabled) throw new Error("Local MCP is disabled");
      return localMcpStatus();
    },
    gatewayStatus: async () => structuredClone(buildMockGatewayStatus()),

    gatewayConfigGet: async () => structuredClone(mockGatewayConfig),

    gatewayConfigSet: async (config) => {
      const port = Number(config.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        throw makeError(
          "invalid_input",
          "端口必须为 1024 至 65535 之间的整数。",
        );
      }
      const customBindIp = config.customBindIp?.trim() || null;
      const hostName = config.hostName?.trim() || null;
      if (config.bindMode === "custom") {
        if (!customBindIp || !isValidMockIp(customBindIp)) {
          throw makeError(
            "invalid_input",
            "自定义 IP 模式下必须填写有效的 IPv4 或 IPv6 地址。",
          );
        }
        const safe =
          isMockLoopbackIp(customBindIp) || isMockTailscaleIp(customBindIp);
        if (!safe && !config.allowLan) {
          throw makeError(
            "invalid_input",
            `安全限制：地址 ${customBindIp} 不是回环或 Tailscale 私有地址，请勾选 allowLan 后再保存。`,
          );
        }
      }
      mockGatewayConfig = {
        enabled: Boolean(config.enabled),
        bindMode: config.bindMode,
        customBindIp,
        port,
        hostName,
        allowLan: Boolean(config.allowLan),
      };
      mockGatewayRunning = mockGatewayConfig.enabled;
      return structuredClone(buildMockGatewayStatus());
    },

    gatewayCreatePairing: async (ttlSecs, publicUrlOverride) => {
      const status = buildMockGatewayStatus();
      if (!status.running || !status.baseUrl) {
        throw makeError(
          "conflict",
          "远控网关未运行，请先开启远控服务后再生成配对二维码。",
        );
      }
      const ttl = Math.min(900, Math.max(60, Math.round(ttlSecs ?? 300)));
      const code = generateMockPairingCode();
      const baseUrl = (publicUrlOverride?.trim() || status.baseUrl).replace(
        /\/+$/,
        "",
      );
      const uri = `braid://pair?v=1&url=${encodeURIComponent(baseUrl)}&code=${encodeURIComponent(code)}&host=${encodeURIComponent(status.hostName)}`;
      return {
        pairingId: ulid(),
        code,
        uri,
        qrSvg: renderMockQrSvg(uri),
        expiresAt: Date.now() + ttl * 1000,
      };
    },

    gatewayDeviceList: async () => structuredClone(mockGatewayDevices),

    gatewayDeviceRevoke: async (deviceId) => {
      const now = Date.now();
      if (deviceId) {
        const target = mockGatewayDevices.find((item) => item.id === deviceId);
        if (!target) return 0;
        if (target.revokedAt === null) {
          target.revokedAt = now;
        }
        target.online = false;
        return 1;
      }
      let revoked = 0;
      for (const item of mockGatewayDevices) {
        if (item.revokedAt === null) {
          item.revokedAt = now;
          item.online = false;
          revoked += 1;
        }
      }
      return revoked;
    },

    gatewayDeviceDelete: async (deviceId) => {
      if (deviceId) {
        const idx = mockGatewayDevices.findIndex(
          (item) => item.id === deviceId,
        );
        if (idx < 0) return 0;
        mockGatewayDevices.splice(idx, 1);
        return 1;
      }
      let removed = 0;
      for (let i = mockGatewayDevices.length - 1; i >= 0; i -= 1) {
        if (mockGatewayDevices[i].revokedAt !== null) {
          mockGatewayDevices.splice(i, 1);
          removed += 1;
        }
      }
      return removed;
    },

    taskSearch: async (query, workspaceId, limit) =>
      searchMockTasks(tasks.values(), eventsByTask, query, workspaceId, limit),
    taskList: async (filter?: TaskFilter) => {
      const query = filter?.query?.trim().toLowerCase() ?? "";
      const list = [...tasks.values()].filter((task) => {
        if (
          filter?.workspaceId !== undefined &&
          filter.workspaceId !== null &&
          task.workspaceId !== filter.workspaceId
        ) {
          return false;
        }
        if (
          filter?.provider !== undefined &&
          filter.provider !== null &&
          task.provider !== filter.provider
        ) {
          return false;
        }
        if (
          filter?.status !== undefined &&
          filter.status !== null &&
          task.status !== filter.status
        ) {
          return false;
        }
        if (
          filter?.archived !== undefined &&
          filter.archived !== null &&
          task.archived !== filter.archived
        ) {
          return false;
        }
        if (
          query.length > 0 &&
          !task.title.toLowerCase().includes(query) &&
          !task.cwd.toLowerCase().includes(query)
        ) {
          return false;
        }
        return true;
      });
      list.sort((a, b) => {
        if (a.pinned !== b.pinned) {
          return a.pinned ? -1 : 1;
        }
        return b.updatedAt - a.updatedAt;
      });
      return list.map((item) => structuredClone(item));
    },

    taskGet: async (taskId) => structuredClone(requireTask(taskId)),

    taskSyncExternal: async (taskId) => {
      const task = requireTask(taskId);
      if (!task.providerSessionId)
        throw makeError("not_found", "任务没有源会话");
      if (["starting", "running", "awaitingApproval"].includes(task.status))
        throw makeError("conflict", "请在当前轮次结束后同步源会话");
      return structuredClone(task);
    },

    taskOpenFile: async (taskId) => {
      const task = requireTask(taskId);
      if (workspaces.get(task.workspaceId)?.sshHostId)
        throw makeError("not_implemented", "请在 SSH 主机上打开远端文件");
    },

    attachmentReadImage: async () => {
      throw makeError("not_implemented", "浏览器请通过拖放或粘贴添加图片");
    },

    taskImportExternalSession: async (input) => {
      const session = seed.externalSessions.find(
        (entry) =>
          entry.provider === input.provider &&
          entry.providerSessionId === input.providerSessionId,
      );
      if (!session) throw makeError("not_found", "历史会话不存在");
      const existing = importedExternalTask(session);
      if (existing) return structuredClone(existing);

      const cwd = session.cwd ?? input.cwd ?? null;
      let workspace = input.workspaceId
        ? requireWorkspace(input.workspaceId)
        : workspaceForExternalCwd(cwd);
      if (!workspace && input.autoAddWorkspace && cwd) {
        workspace = {
          id: ulid(),
          name: extractWorkspaceName(cwd),
          path: cwd,
          defaultProvider: settings.defaultProvider,
          isGit: false,
          pinned: false,
          archived: false,
          createdAt: Date.now(),
        };
        workspaces.set(workspace.id, workspace);
      }
      const now = Date.now();
      const task: Task = {
        id: ulid(),
        workspaceId: workspace?.id ?? SCRATCH_WORKSPACE_ID,
        title: input.title ?? session.title,
        provider: input.provider,
        model: session.model,
        mode: null,
        effort: null,
        approvalPolicy: "ask",
        status: "disconnected",
        unread: false,
        cwd: cwd ?? workspace?.path ?? scratchWorkspace.path,
        worktree: null,
        providerSessionId: input.providerSessionId,
        diffStats: { files: 0, additions: 0, deletions: 0 },
        pinned: false,
        archived: false,
        createdAt: now,
        updatedAt: now,
        lastEventSeq: 0,
      };
      const turnId = ulid();
      const commandId = ulid();
      const itemId = ulid();
      tasks.set(task.id, task);
      emitTaskEvent(task, turnId, {
        type: "turnStarted",
        turnId,
        content: [{ text: { text: `请${session.title}，并记录验证结果。` } }],
      });
      emitTaskEvent(task, turnId, {
        type: "toolCallStarted",
        itemId: commandId,
        kind: "execute",
        title: "pnpm test",
        input: { command: "pnpm test" },
        locations: [],
      });
      emitTaskEvent(task, turnId, {
        type: "toolCallUpdated",
        itemId: commandId,
        status: "completed",
        title: null,
        output: { terminal: { output: "12 tests passed", exitCode: 0 } },
        locations: null,
      });
      const isDesktopAgy =
        session.source === "antigravity-desktop" ||
        session.providerSessionId.startsWith("desktop:");
      const sourceDisplayName =
        session.source === "antigravity-desktop"
          ? "Antigravity 桌面版"
          : session.source === "antigravity-cli"
            ? "Antigravity CLI"
            : session.source === "codex"
              ? "Codex"
              : session.source === "claude"
                ? "Claude Code"
                : (providers.get(task.provider)?.displayName ?? task.provider);
      emitTaskEvent(task, turnId, {
        type: "messageDelta",
        itemId,
        text: isDesktopAgy
          ? `已从 Antigravity 桌面版数据目录读取完整历史上下文。

- 保留原会话所属项目目录与 \`desktop:\` 命名空间标识
- 后续发送消息将自动路由至 \`--app-data-dir antigravity\` 进程池续聊
- 导入阶段仅执行回放与关闭，未消耗任何额外 token`
          : `已完成检查并保存结果。

- 保留原始会话的项目目录和上下文
- 为中文及含空格的 Windows 路径补充了回归用例
- 本轮 12 项测试通过`,
      });
      emitTaskEvent(task, turnId, { type: "messageDone", itemId });
      emitTaskEvent(task, turnId, {
        type: "turnCompleted",
        turnId,
        stopReason: "endTurn",
        usage: null,
        durationMs: 6400,
      });
      emitTaskEvent(task, null, {
        type: "notice",
        level: "info",
        message: `已从 ${sourceDisplayName} 导入历史会话，可直接继续对话`,
      });
      emitTaskUpdated(task);
      return structuredClone(task);
    },

    taskCreate: (input) => createTask(input),

    taskSideQuestion: async (taskId, question) => {
      const task = requireTask(taskId);
      if (task.provider !== "minimax")
        throw makeError("not_implemented", "mcode/session/btw");
      if (
        task.archived ||
        !task.providerSessionId ||
        !["idle", "running", "awaitingApproval"].includes(task.status) ||
        !question.trim() ||
        question.trim().length > 4096
      )
        throw makeError("conflict", "No live session or invalid question");
      return `MiniMax Code · /btw · ${question.trim()}`;
    },

    taskSideQuestionV2: async (
      input: SideQuestionInput,
    ): Promise<SideQuestionResult> => {
      const trimmed = input.question.trim();
      if (!trimmed || [...trimmed].length > 4096) {
        throw makeError("conflict", "Expected a question of 1–4096 characters");
      }
      const task = requireTask(input.taskId);
      if (task.archived) {
        throw makeError(
          "conflict",
          "Archived task does not support side questions",
        );
      }
      if (task.status === "starting") {
        throw makeError("conflict", "Session is still starting");
      }

      const requestedProvider = input.provider?.trim() || null;
      const requestedModel = input.model?.trim() || null;
      const targetProvider = requestedProvider ?? task.provider;
      const targetModel =
        requestedModel ??
        (targetProvider === task.provider ? task.model : null);

      const isScratch = isScratchWorkspaceId(task.workspaceId);
      if (!isScratch) {
        const ws = requireWorkspace(task.workspaceId);
        const wsHost =
          ws.sshHostId ?? parseRemoteProviderId(task.provider)?.hostId ?? null;
        const targetHost =
          parseRemoteProviderId(targetProvider)?.hostId ?? null;
        if (
          targetHost !== wsHost ||
          (targetProvider.startsWith("ssh:") && targetHost === null)
        ) {
          throw makeError("conflict", "请选择与工作区位于同一主机的 Agent。");
        }
      } else if (
        targetProvider.startsWith("ssh:") &&
        parseRemoteProviderId(targetProvider) === null
      ) {
        throw makeError("conflict", "请选择有效的本地或 SSH 远程 Agent。");
      }

      const switchingProvider = Boolean(
        requestedProvider && requestedProvider !== task.provider,
      );
      const switchingModel = Boolean(
        requestedModel && requestedModel !== task.model,
      );
      const canUseNative =
        !switchingProvider &&
        !switchingModel &&
        task.provider === "minimax" &&
        Boolean(task.providerSessionId) &&
        ["idle", "running", "awaitingApproval"].includes(task.status);

      if (canUseNative) {
        return {
          answer: `MiniMax Code · /btw · ${trimmed}`,
          mode: "native",
          provider: task.provider,
          model: task.model,
          durationMs: 180,
        };
      }

      return {
        answer: `**${targetProvider}** 只读旁路回答（基于任务「${task.title}」快照）：\n\n已收到问题：「${trimmed}」。当前主会话不会被中断或修改。`,
        mode: "isolated",
        provider: targetProvider,
        model: targetModel,
        durationMs: 420,
      };
    },

    taskHandoffPreview: async (taskId) => {
      const source = requireTask(taskId);
      const scratch = isScratchWorkspaceId(source.workspaceId);
      const workspace = scratch
        ? scratchWorkspace
        : requireWorkspace(source.workspaceId);
      const history = eventsByTask.get(taskId) ?? [];

      const renderBlocks = (blocks: ContentBlock[], limit: number) =>
        blocks
          .map((block) =>
            "text" in block
              ? block.text.text
              : "fileRef" in block
                ? `附件：${block.fileRef.path}`
                : "〔图片附件〕",
          )
          .join("\n")
          .slice(0, limit)
          .trim();

      const compact = (text: string, limit: number) => {
        const clean = text.replace(/\s+/g, " ").trim();
        return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
      };

      const turns: Array<{
        index: number;
        user: string;
        steered: string[];
        reply: string;
      }> = [];
      const constraints: string[] = [];
      const constraintKeys = new Set<string>();
      let goalText = "";
      let goalKey = "";
      const pendingReplies = new Map<string, string>();
      let latestReply = "";
      let latestPlan: Array<{ content: string; status: string }> = [];
      const errors: string[] = [];
      const errorKeys = new Set<string>();
      const tools: Array<{
        kind: string;
        title: string;
        inputSummary?: string;
        status: string;
        outputSummary?: string;
        exitCode?: number | null;
      }> = [];
      const toolIdx = new Map<string, number>();

      const pushConstraint = (raw: string) => {
        const trimmed = raw.trim();
        if (!trimmed) return;
        const excerpt =
          trimmed.length > 400 ? `${trimmed.slice(0, 400)}…` : trimmed;
        const key = excerpt.replace(/\s+/g, " ");
        if (key === goalKey || constraintKeys.has(key)) return;
        constraintKeys.add(key);
        constraints.push(excerpt);
      };

      for (const { event } of history) {
        switch (event.type) {
          case "turnStarted": {
            const text = renderBlocks(event.content, 1600);
            const first = turns.length === 0;
            turns.push({
              index: turns.length + 1,
              user: text,
              steered: [],
              reply: "",
            });
            if (first && !goalText) {
              goalText = text;
              goalKey = text.replace(/\s+/g, " ");
            } else {
              pushConstraint(text);
            }
            break;
          }
          case "turnSteered": {
            const trimmed = event.text.trim();
            if (!trimmed) break;
            const currentTurn = turns.at(-1);
            if (currentTurn) currentTurn.steered.push(compact(trimmed, 240));
            pushConstraint(trimmed);
            break;
          }
          case "messageDelta": {
            const prev = pendingReplies.get(event.itemId) ?? "";
            if (prev.length < 1600) {
              pendingReplies.set(
                event.itemId,
                (prev + event.text).slice(0, 1600),
              );
            }
            break;
          }
          case "messageDone": {
            const text = pendingReplies.get(event.itemId);
            pendingReplies.delete(event.itemId);
            if (text?.trim()) {
              latestReply = text.trim();
              const currentTurn = turns.at(-1);
              if (currentTurn) currentTurn.reply = latestReply;
            }
            break;
          }
          case "turnCompleted":
            pendingReplies.clear();
            break;
          case "planUpdated":
            latestPlan = event.entries;
            break;
          case "toolCallStarted": {
            let inputSummary: string | undefined;
            if (event.input && typeof event.input === "object") {
              const obj = event.input as Record<string, unknown>;
              for (const key of [
                "command",
                "cmd",
                "script",
                "path",
                "filePath",
                "query",
              ]) {
                const value = obj[key];
                if (typeof value === "string" && value.trim()) {
                  inputSummary = compact(value, 160);
                  break;
                }
              }
            }
            if (!inputSummary && event.locations[0]?.path) {
              inputSummary = compact(event.locations[0].path, 160);
            }
            toolIdx.set(event.itemId, tools.length);
            tools.push({
              kind: event.kind,
              title: event.title,
              inputSummary,
              status: "inProgress",
            });
            break;
          }
          case "toolCallUpdated": {
            let idx = toolIdx.get(event.itemId);
            if (idx === undefined) {
              idx = tools.length;
              toolIdx.set(event.itemId, idx);
              tools.push({
                kind: "other",
                title: event.title ?? event.itemId,
                status: event.status,
              });
            }
            const record = tools[idx];
            record.status = event.status;
            if (event.title?.trim()) record.title = event.title;
            if (event.output) {
              if ("terminal" in event.output) {
                record.exitCode = event.output.terminal.exitCode;
                const text = event.output.terminal.output.trim();
                if (text) {
                  record.outputSummary =
                    text.length > 600 ? `…\n${text.slice(-600)}` : text;
                }
              } else if ("text" in event.output) {
                const text = event.output.text.text.trim();
                if (text) {
                  record.outputSummary =
                    text.length > 600 ? `…\n${text.slice(-600)}` : text;
                }
              } else if ("diff" in event.output && !record.outputSummary) {
                record.outputSummary = `diff: ${event.output.diff.path}`;
              }
            }
            break;
          }
          case "error": {
            const msg = compact(event.message, 240);
            const key = msg.replace(/\s+/g, " ");
            if (msg && !errorKeys.has(key)) {
              errorKeys.add(key);
              errors.push(msg);
              if (errors.length > 5) errors.shift();
            }
            break;
          }
          default:
            break;
        }
      }

      const resolvedGoal = goalText || source.title;
      const planChecklist = latestPlan
        .slice(0, 30)
        .map(
          ({ status, content }) =>
            `- ${status === "completed" ? "[x]" : "[ ]"} ${status === "inProgress" ? "（进行中）" : ""}${compact(content, 240)}`,
        )
        .join("\n");
      const planSection = latestPlan.length
        ? `进度：${latestPlan.filter((entry) => entry.status === "completed").length} / ${latestPlan.length} 已完成\n\n${planChecklist}`
        : null;

      const recentTurns = turns.slice(-5).map((turn) => {
        const steeredSuffix = turn.steered.length
          ? `（运行中追加：${turn.steered.join("；")}）`
          : "";
        const userLine = `第 ${turn.index} 轮 · 用户：${compact(turn.user, 240) || "（无文本）"}${steeredSuffix}`;
        return turn.reply
          ? `${userLine}\n助手：${compact(turn.reply, 320)}`
          : userLine;
      });

      const isTestTool = (record: (typeof tools)[number]) => {
        if (record.kind !== "execute") return false;
        const hay =
          `${record.title} ${record.inputSummary ?? ""}`.toLowerCase();
        return /\b(test|tests|check|vitest|jest|pytest|clippy|lint|eslint|biome|tsc|typecheck|cargo)\b/.test(
          hay,
        );
      };
      const formatDescriptor = (record: (typeof tools)[number]) =>
        record.inputSummary &&
        !record.title.toLowerCase().includes(record.inputSummary.toLowerCase())
          ? `${record.title} — ${record.inputSummary}`
          : record.title;

      const latestTestTool =
        [...tools]
          .reverse()
          .find(
            (record) =>
              isTestTool(record) &&
              (record.status === "completed" || record.status === "failed"),
          ) ?? [...tools].reverse().find((record) => isTestTool(record));

      const latestTestResult = latestTestTool
        ? (() => {
            const failed =
              latestTestTool.status === "failed" ||
              (latestTestTool.exitCode != null &&
                latestTestTool.exitCode !== 0);
            const statusLabel = failed
              ? "失败"
              : latestTestTool.status === "completed"
                ? "通过"
                : "进行中";
            const exitText =
              latestTestTool.exitCode != null
                ? `（exit ${latestTestTool.exitCode}）`
                : "";
            const header = `命令：${formatDescriptor(latestTestTool)}\n状态：${statusLabel}${exitText}`;
            return latestTestTool.outputSummary
              ? `${header}\n\n\`\`\`text\n${latestTestTool.outputSummary}\n\`\`\``
              : header;
          })()
        : null;

      const openIssues: string[] = [];
      for (const entry of latestPlan) {
        if (entry.status === "inProgress") {
          openIssues.push(`[进行中计划] ${compact(entry.content, 200)}`);
        } else if (entry.status === "pending") {
          openIssues.push(`[待完成计划] ${compact(entry.content, 200)}`);
        }
      }
      for (const err of errors) openIssues.push(`错误：${err}`);
      for (const record of tools
        .filter(
          (item) =>
            item.status === "failed" ||
            (item.exitCode != null && item.exitCode !== 0),
        )
        .slice(-3)) {
        const exitText =
          record.exitCode != null ? `（exit ${record.exitCode}）` : "";
        openIssues.push(`失败工具：${formatDescriptor(record)}${exitText}`);
      }

      const toolHistory = tools.length
        ? tools
            .slice(-40)
            .map((record) => {
              const failed =
                record.status === "failed" ||
                (record.exitCode != null && record.exitCode !== 0);
              const glyph = failed
                ? "✗"
                : record.status === "completed"
                  ? "✓"
                  : "…";
              const exitText =
                record.exitCode != null ? ` (exit ${record.exitCode})` : "";
              return `- [${glyph}] ${record.kind}: ${formatDescriptor(record)}${exitText}`;
            })
            .join("\n")
        : null;

      const summary = [`## 原任务目标\n\n${resolvedGoal}`];
      if (constraints.length) {
        summary.push(
          `## 用户追加要求与约束\n\n${constraints.map((item) => `- ${item}`).join("\n")}`,
        );
      }
      summary.push("## 已完成进展");
      if (planChecklist) summary.push(`最近一次计划\n\n${planChecklist}`);
      summary.push(
        latestReply
          ? `最近一次 Agent 回复\n\n${latestReply}`
          : "暂无已完成的 Agent 回复。",
      );
      if (latestTestResult) {
        summary.push(`## 最近一次测试结果\n\n${latestTestResult}`);
      }
      if (openIssues.length) {
        summary.push(
          `## 尚未解决的问题\n\n${openIssues.map((item) => `- ${item}`).join("\n")}`,
        );
      }
      const diffs = scratch ? [] : await mockApi.diffTask(taskId);
      let diffSection: string | null = null;
      if (!scratch) {
        const list = diffs
          .map(
            ({ path, additions, deletions }) =>
              `- ${path}（+${additions} / −${deletions}）`,
          )
          .join("\n");
        const patch = diffs
          .map(
            ({ path }) => diffsByTask.get(taskId)?.files[path]?.unified ?? "",
          )
          .join("\n");
        const inline =
          patch.trim() &&
          new TextEncoder().encode(patch).length <= 12 * 1024 &&
          !diffs.some(({ binary }) => binary);
        const diffBlockParts = [list || "暂无改动。"];
        if (diffs.length) {
          diffBlockParts.push(
            inline
              ? `~~~diff\n${patch.trimEnd()}\n~~~`
              : "请在任务目录中按需查看完整 diff。",
          );
          diffSection = diffBlockParts.join("\n\n");
        }
        summary.push(`## 当前代码改动\n\n${diffBlockParts.join("\n\n")}`);
      }
      summary.push(
        "## 补充说明\n\n<!-- 在此填写下一步、验收条件或注意事项。 -->",
      );

      const sections: HandoffSections = {
        goal: resolvedGoal || null,
        userConstraints: constraints.slice(-30),
        recentTurns,
        plan: planSection,
        diff: diffSection,
        latestTestResult,
        openIssues: openIssues.slice(0, 15),
        toolHistory,
      };
      return {
        title: `${source.title} · 转交`,
        summary: summary.join("\n\n"),
        changedFiles: diffs.map(({ path }) => path),
        hasWorktree: Boolean(source.worktree),
        canCreateWorktree: !scratch && workspace.isGit && !workspace.sshHostId,
        sections,
      };
    },

    taskHandoff: async (input) => {
      const source = requireTask(input.sourceTaskId);
      const active = ["running", "starting", "awaitingApproval"];
      const isScratch = isScratchWorkspaceId(source.workspaceId);
      if (
        active.includes(source.status) ||
        (!isScratch &&
          [...tasks.values()].some(
            (task) =>
              task.id !== source.id &&
              task.workspaceId === source.workspaceId &&
              task.cwd === source.cwd &&
              active.includes(task.status),
          ))
      ) {
        throw makeError("conflict", "请等待当前目录的任务结束，再转交。");
      }
      if (!input.handoffPrompt.trim())
        throw makeError("invalid_input", "请填写交接说明。");
      const workspace = isScratch
        ? scratchWorkspace
        : requireWorkspace(source.workspaceId);
      const remote = parseRemoteProviderId(input.targetProvider);
      const remoteHost = remote ? requireSshHost(remote.hostId) : null;
      const provider = remote
        ? remote.isCustomAcp
          ? providers.get(input.targetProvider)
          : buildRemoteProviderInfo(requireSshHost(remote.hostId), remote.kind)
        : seedProviders.get(input.targetProvider);
      if (
        (!isScratch &&
          (remote?.hostId ?? null) !== (workspace.sshHostId ?? null)) ||
        (remoteHost && !remoteHost.enabled) ||
        !provider ||
        provider.status !== "ready" ||
        !isProviderEffectivelyEnabled(input.targetProvider)
      ) {
        throw makeError("conflict", "请选择与工作区位于同一主机的可用 Agent。");
      }
      const useWorktree = input.worktreeMode === "newWorktree";
      if (
        useWorktree &&
        (!workspace.isGit ||
          workspace.sshHostId ||
          isScratchWorkspaceId(source.workspaceId))
      ) {
        throw makeError("conflict", "只有本地 Git 工作区可新建转交 Worktree。");
      }
      const lastTurn = [...(eventsByTask.get(source.id) ?? [])]
        .reverse()
        .find(({ event }) => event.type === "turnStarted");
      const task = await createTask(
        {
          workspaceId: source.workspaceId,
          provider: input.targetProvider,
          model: input.model,
          mode: input.mode,
          effort: input.effort,
          approvalPolicy: input.approvalPolicy,
          useWorktree,
          baseBranch: useWorktree ? source.worktree?.branch : undefined,
          title: input.title?.trim() || `${source.title} · 转交`,
          initialPrompt: [{ text: { text: input.handoffPrompt } }],
        },
        {
          taskId: source.id,
          kind: "handoff",
          turnId: lastTurn?.turnId ?? null,
        },
        useWorktree ? undefined : source,
      );
      emitTaskEvent(source, null, {
        type: "notice",
        level: "info",
        message: `已转交给 ${provider.displayName}：${task.title}`,
      });
      return task;
    },

    taskFork: async (taskId, upToSeq) => {
      const source = requireTask(taskId);
      const history = (eventsByTask.get(taskId) ?? []).filter(
        ({ seq }) => seq <= (upToSeq ?? source.lastEventSeq),
      );
      const completedTurns = new Set<string>();
      const messages = new Set<string>();
      const reasoning = new Set<string>();
      const tools = new Set<string>();
      const approvals = new Set<string>();
      for (const { event } of history) {
        if (event.type === "turnCompleted") completedTurns.add(event.turnId);
        if (event.type === "messageDone") messages.add(event.itemId);
        if (event.type === "reasoningDone") reasoning.add(event.itemId);
        if (
          event.type === "toolCallUpdated" &&
          (event.status === "completed" || event.status === "failed")
        )
          tools.add(event.itemId);
        if (event.type === "permissionResolved") approvals.add(event.requestId);
      }
      const id = ulid();
      const usedIds = new Set<string>();
      let activeTurn: string | null = null;
      const replay: TaskEventEnvelope[] = [];
      for (const envelope of history) {
        const { event, turnId } = envelope;
        const turnFinished = completedTurns.has(turnId ?? activeTurn ?? "");
        switch (event.type) {
          case "turnStarted":
            activeTurn = event.turnId;
            break;
          case "turnCompleted":
            activeTurn = null;
            break;
          case "messageDelta":
            if (!turnFinished && !messages.has(event.itemId)) continue;
            break;
          case "reasoningDelta":
            if (!turnFinished && !reasoning.has(event.itemId)) continue;
            break;
          case "toolCallStarted":
          case "toolCallUpdated":
            if (!tools.has(event.itemId)) continue;
            break;
          case "permissionRequested":
            if (!approvals.has(event.requestId)) continue;
            break;
        }
        if ("itemId" in event && event.itemId !== null)
          usedIds.add(event.itemId);
        replay.push({
          ...structuredClone(envelope),
          taskId: id,
          seq: replay.length + 1,
        });
      }
      const now = Date.now();
      const task: Task = {
        ...source,
        id,
        title: source.title.endsWith(" · 分支")
          ? source.title
          : `${source.title} · 分支`,
        status: "disconnected",
        unread: false,
        worktree: null,
        providerSessionId: null,
        diffStats: { files: 0, additions: 0, deletions: 0 },
        pinned: false,
        archived: false,
        createdAt: now,
        updatedAt: now,
        lastEventSeq: replay.length,
        parent: {
          taskId,
          kind: "fork",
          turnId:
            [...history]
              .reverse()
              .find(
                ({ event }) =>
                  event.type === "turnStarted" ||
                  event.type === "turnCompleted",
              )?.turnId ?? null,
        },
      };
      tasks.set(id, task);
      eventsByTask.set(id, replay);
      usedItemIdsByTask.set(id, usedIds);
      emitTaskEvent(task, null, {
        type: "notice",
        level: "info",
        message: `已从「${source.title}」分支到此会话，发送消息将沿着此处上下文继续。`,
      });
      emitTaskUpdated(task);
      return structuredClone(task);
    },

    taskEvents: async (taskId, afterSeq, limit) => {
      requireTask(taskId);
      const history = eventsByTask.get(taskId) ?? [];
      const max = Math.max(0, limit);
      return history
        .filter((env) => env.seq > afterSeq)
        .slice(0, max)
        .map((env) => structuredClone(env));
    },

    taskEventsTail: async (taskId, beforeSeq, limit) => {
      requireTask(taskId);
      const history = eventsByTask.get(taskId) ?? [];
      const max = limit == null ? 250 : Math.max(0, limit);
      const page: TaskEventsTailPage = {
        events: [],
        hasMore: false,
        earliestSeq: null,
        turnSummaries: null,
      };
      if (max === 0) return page;
      const eligible =
        beforeSeq == null
          ? history
          : history.filter((env) => env.seq < beforeSeq);
      let start = Math.max(0, eligible.length - max);
      // Align tail boundary back to the owning `turnStarted` so streamed messages/code fences stay intact.
      if (start > 0 && eligible[start]?.event.type !== "turnStarted") {
        const floor = Math.max(0, start - 10_000);
        for (let idx = start - 1; idx >= floor; idx -= 1) {
          if (eligible[idx]?.event.type === "turnStarted") {
            start = idx;
            break;
          }
        }
      }
      const selected = eligible.slice(start).map((env) => structuredClone(env));
      let turnSummaries: TaskTurnSummary[] | null = null;
      if (beforeSeq == null) {
        turnSummaries = [];
        for (const env of history) {
          if (env.event.type !== "turnStarted") continue;
          const parts: string[] = [];
          let hasImage = false;
          for (const block of env.event.content) {
            if ("text" in block) {
              const trimmed = block.text.text.trim();
              if (trimmed) parts.push(trimmed);
            } else if ("fileRef" in block) {
              const trimmed = block.fileRef.path.trim();
              if (trimmed) parts.push(trimmed);
            } else if ("image" in block) {
              hasImage = true;
            }
          }
          const collapsed = parts.join(" ").replace(/\s+/g, " ").trim();
          const preview =
            collapsed.length > 240 ? `${collapsed.slice(0, 240)}…` : collapsed;
          turnSummaries.push({
            seq: env.seq,
            turnId: env.event.turnId || env.turnId || `seq-${env.seq}`,
            ts: env.ts,
            preview,
            hasImage,
          });
        }
      }
      return {
        events: selected,
        hasMore: start > 0,
        earliestSeq: selected[0]?.seq ?? null,
        turnSummaries,
      };
    },

    taskEditAndResend: async ({ taskId, targetSeq, content }) => {
      const source = requireTask(taskId);
      if (
        source.archived ||
        ["running", "starting", "awaitingApproval"].includes(source.status)
      ) {
        throw makeError(
          "conflict",
          "请先停止当前任务，或取消归档后再编辑消息。",
        );
      }
      const history = eventsByTask.get(taskId) ?? [];
      const index = history.findIndex(
        ({ seq, event }) => seq === targetSeq && event.type === "turnStarted",
      );
      if (index < 0) {
        throw makeError("not_found", "原消息已不存在，请刷新后重试。");
      }
      if (!content.length) throw makeError("invalid_input", "请输入消息内容。");
      let task = source;
      if (source.provider === "codex" || source.provider.endsWith(":codex")) {
        eventsByTask.set(
          taskId,
          history.filter(({ seq }) => seq < targetSeq),
        );
        source.lastEventSeq = targetSeq - 1;
        source.status = "disconnected";
      } else {
        const hasEarlierTurn = history
          .slice(0, index)
          .some(({ event }) => event.type === "turnStarted");
        task = requireTask(
          (await mockApi.taskFork(taskId, hasEarlierTurn ? targetSeq - 1 : 0))
            .id,
        );
        source.archived = true;
        source.updatedAt = Date.now();
        emitTaskUpdated(source);
      }
      await startPromptOnTask(task, content);
      return structuredClone(task);
    },

    taskPrompt: async (taskId, content) => {
      const task = requireTask(taskId);
      repairedCompareTasks.add(taskId);
      return startPromptOnTask(task, content);
    },

    taskSteeringTurn: async (taskId) => steeringTurn(taskId),
    taskSteer: async (taskId, turnId, text) => {
      const message = text.trim();
      if (
        !message ||
        message.startsWith("/") ||
        steeringTurn(taskId) !== turnId
      )
        throw makeError("conflict", "Turn is unavailable for steering");
      emitTaskEvent(requireTask(taskId), turnId, {
        type: "turnSteered",
        text: message,
      });
    },

    taskCancel: async (taskId) => {
      const task = requireTask(taskId);
      const control = activeTurns.get(taskId);
      if (control) {
        control.cancelled = true;
        for (const wake of [...control.cancelWaiters]) {
          wake();
        }
        return;
      }
      if (
        task.status === "starting" ||
        task.status === "running" ||
        task.status === "awaitingApproval"
      ) {
        clearPendingApprovalsForTask(taskId);
        const turnId = ulid();
        emitTaskEvent(task, turnId, {
          type: "turnCompleted",
          turnId,
          stopReason: "cancelled",
          usage: null,
          durationMs: 0,
        });
        task.status = "cancelled";
        task.unread = true;
        emitTaskUpdated(task);
      }
    },

    taskSetModel: async (taskId, value) => {
      const task = requireTask(taskId);
      task.model = value;
      emitTaskEvent(task, null, { type: "modelChanged", model: value });
      emitTaskUpdated(task);
    },

    taskSetMode: async (taskId, value) => {
      const task = requireTask(taskId);
      task.mode = value;
      emitTaskEvent(task, null, { type: "modeChanged", mode: value });
      emitTaskUpdated(task);
    },

    taskSetEffort: async (taskId, effort: Effort | null) => {
      const task = requireTask(taskId);
      task.effort = effort;
      task.updatedAt = Date.now();
      emitTaskUpdated(task);
    },

    taskUpdate: async (taskId, patch: TaskPatch) => {
      const task = requireTask(taskId);
      if (
        patch.approvalPolicy != null &&
        patch.approvalPolicy !== task.approvalPolicy
      ) {
        if (["starting", "running", "awaitingApproval"].includes(task.status)) {
          throw makeError(
            "conflict",
            "任务运行中暂不可修改权限策略，请等待当前轮次结束或停止后再切换",
          );
        }
        task.approvalPolicy = patch.approvalPolicy;
        if (task.providerSessionId) task.status = "disconnected";
      }
      if (patch.title !== undefined && patch.title !== null) {
        task.title = patch.title;
      }
      if (patch.pinned !== undefined && patch.pinned !== null) {
        task.pinned = patch.pinned;
      }
      if (patch.archived !== undefined && patch.archived !== null) {
        task.archived = patch.archived;
      }
      if (patch.unread !== undefined && patch.unread !== null) {
        task.unread = patch.unread;
      }
      task.updatedAt = Date.now();
      emitTaskUpdated(task);
      return structuredClone(task);
    },

    taskDelete: async (taskId) => {
      requireTask(taskId);
      const control = activeTurns.get(taskId);
      if (control) {
        control.aborted = true;
        for (const wake of [...control.cancelWaiters]) {
          wake();
        }
        activeTurns.delete(taskId);
      }
      clearPendingApprovalsForTask(taskId);
      clearAllPendingQuestionsForTask(taskId);
      tasks.delete(taskId);
      eventsByTask.delete(taskId);
      diffsByTask.delete(taskId);
      rotationByTask.delete(taskId);
      turnCountByTask.delete(taskId);
      usedItemIdsByTask.delete(taskId);
      for (const cmp of comparisons.values()) {
        cmp.entries = cmp.entries.filter((entry) => entry.taskId !== taskId);
        if (cmp.winnerTaskId === taskId) {
          cmp.winnerTaskId = null;
        }
      }
      botsModule.onTaskDeleted(taskId);
    },

    taskRetry: async (taskId) => {
      const task = requireTask(taskId);
      clearPendingApprovalsForTask(taskId);
      task.status = "starting";
      emitTaskUpdated(task);
      emitSessionStartup(task);
      emitTaskEvent(task, null, {
        type: "notice",
        level: "info",
        message: "已重新启动会话，可继续发送消息。",
      });
      task.status = "idle";
      task.unread = false;
      emitTaskUpdated(task);
    },

    approvalRespond: async (taskId, requestId, optionId) => {
      const task = requireTask(taskId);
      const key = `${taskId}:${requestId}`;
      const hadPending = pendingApprovals.delete(key);
      const control = activeTurns.get(taskId);

      if (!hadPending && !control) {
        throw makeError(
          "not_found",
          `Pending approval '${requestId}' not found for task '${taskId}'`,
        );
      }

      const turnId =
        control?.turnId ??
        botsModule.getManagedTurnId(taskId) ??
        "turn-seed-await-1";
      emitTaskEvent(task, turnId, {
        type: "permissionResolved",
        requestId,
        optionId,
        byPolicy: false,
      });

      const hasOtherPending =
        [...pendingApprovals.values()].some((item) => item.taskId === taskId) ||
        [...pendingQuestions.values()].some(
          (item) => item.taskId === taskId && item.mode === "blockingRpc",
        );
      if (!hasOtherPending && task.status === "awaitingApproval") {
        task.status = "running";
        emitTaskUpdated(task);
      }

      if (control) {
        const waiter = control.pendingPermissions.get(requestId);
        if (waiter) {
          control.pendingPermissions.delete(requestId);
          waiter(optionId);
        } else {
          control.earlyPermissions.set(requestId, optionId);
        }
      } else if (taskId === "task-awaiting" && requestId === "r-seed-1") {
        resolveSeededApproval(task, requestId, optionId);
      } else {
        botsModule.onApprovalResolved(taskId, requestId, optionId);
      }
    },

    approvalListPending: async () =>
      [...pendingApprovals.values()].map((item) => structuredClone(item)),

    questionListPending: async () =>
      [...pendingQuestions.values()]
        .sort((a, b) => a.requestedAt - b.requestedAt)
        .map((item) => structuredClone(item)),

    questionRespond: async (taskId, requestId, answers, dismissed = false) => {
      const task = requireTask(taskId);
      const key = `${taskId}:${requestId}`;
      const pending = pendingQuestions.get(key);
      if (!pending) {
        throw makeError(
          "not_found",
          `Pending question '${requestId}' not found for task '${taskId}'`,
        );
      }

      const normalized = dismissed
        ? []
        : normalizeMockAnswers(pending.questions, answers);

      if (pending.mode === "blockingRpc") {
        pendingQuestions.delete(key);
        const control = activeTurns.get(taskId);
        emitTaskEvent(
          task,
          control?.turnId ?? botsModule.getManagedTurnId(taskId),
          {
            type: "questionResolved",
            requestId,
            answers: normalized,
            dismissed,
          },
        );
        const hasOtherPending =
          [...pendingApprovals.values()].some(
            (item) => item.taskId === taskId,
          ) ||
          [...pendingQuestions.values()].some(
            (item) => item.taskId === taskId && item.mode === "blockingRpc",
          );
        if (!hasOtherPending && task.status === "awaitingApproval") {
          task.status = "running";
          emitTaskUpdated(task);
        }
        if (control) {
          const waiter = control.pendingQuestions.get(requestId);
          if (waiter) {
            control.pendingQuestions.delete(requestId);
            waiter({ answers: normalized, dismissed });
          } else {
            control.earlyQuestions.set(requestId, {
              answers: normalized,
              dismissed,
            });
          }
        } else {
          botsModule.onQuestionResolved(taskId, requestId, dismissed);
        }
        return;
      }

      // PromptReply path
      if (dismissed) {
        pendingQuestions.delete(key);
        emitTaskEvent(task, null, {
          type: "questionResolved",
          requestId,
          answers: [],
          dismissed: true,
        });
        return;
      }

      const replyText = formatMockPromptReply(pending.questions, normalized);
      pendingQuestions.delete(key);
      emitTaskEvent(task, null, {
        type: "questionResolved",
        requestId,
        answers: normalized,
        dismissed: false,
      });
      await startPromptOnTask(task, [{ text: { text: replyText } }]);
    },

    gitStatus: async (taskId): Promise<GitStatus> => {
      const task = requireTask(taskId);
      if (isScratchWorkspaceId(task.workspaceId)) {
        return {
          branch: null,
          ahead: 0,
          behind: 0,
          changed: 0,
          untracked: 0,
          isWorktree: false,
        };
      }
      const store = diffsByTask.get(taskId);
      const summaries = store?.summaries ?? [];
      const untracked = summaries.filter((s) => s.change === "added").length;
      const changed = summaries.length - untracked;
      const wsBranch =
        workspaceBranches.get(task.workspaceId)?.current ?? "main";
      return {
        branch: task.worktree?.branch ?? wsBranch,
        ahead: task.worktree ? 1 : 0,
        behind: 0,
        changed,
        untracked,
        isWorktree: task.worktree !== null,
      };
    },

    diffTask: async (taskId) => {
      requireTask(taskId);
      const store = diffsByTask.get(taskId);
      if (store) return structuredClone(store.summaries);
      const fallback = fallbackEventDiffs(eventsByTask.get(taskId) ?? []);
      return structuredClone(fallback.summaries);
    },

    diffTurn: async (taskId, turnId) => {
      requireTask(taskId);
      const store = diffsByTask.get(taskId);
      if (store?.byTurn[turnId]) {
        return structuredClone(store.byTurn[turnId].summaries);
      }
      const fallback = fallbackEventDiffs(
        eventsByTask.get(taskId) ?? [],
        turnId,
      );
      return structuredClone(fallback.summaries);
    },

    diffFile: async (taskId, path, scope) => {
      requireTask(taskId);
      if (isUnsafeRelativePath(path)) {
        throw makeError("invalid_path", `Path escapes workspace: '${path}'`);
      }
      const normalized = normalizePath(path);
      const store = diffsByTask.get(taskId);
      let found =
        scope === "task"
          ? (store?.files[normalized] ?? store?.files[path])
          : (store?.byTurn[scope]?.files[normalized] ??
            store?.byTurn[scope]?.files[path] ??
            store?.files[normalized]);
      if (!found) {
        const fallback = fallbackEventDiffs(
          eventsByTask.get(taskId) ?? [],
          scope === "task" ? undefined : scope,
        );
        const rec = fallback.files[normalized];
        if (rec) {
          if (!rec.unified) {
            const entry = fileContents.get(normalized);
            if (entry && !entry.binary && entry.text !== undefined) {
              rec.newText = entry.text;
            }
          }
          found = rec;
        }
      }
      if (!found) {
        throw makeError(
          "not_found",
          `Diff for '${path}' not found in scope '${scope}'`,
        );
      }
      return structuredClone(found);
    },

    fileRead: async (taskId, path): Promise<FileReadResult> => {
      const task = requireTask(taskId);
      const ws = workspaces.get(task.workspaceId);
      const normForMatch = (raw: string) => {
        const s = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
        return /^[A-Za-z]:\//.test(s) ? s.toLowerCase() : s;
      };
      const candidateKey = normForMatch(path);
      const inAdditionalDir =
        Boolean(ws?.additionalPaths?.length) &&
        !path.split(/[\\/]/).includes("..") &&
        ws?.additionalPaths?.some((dir) => {
          const rootKey = normForMatch(dir);
          return (
            rootKey.length > 0 &&
            (candidateKey === rootKey || candidateKey.startsWith(`${rootKey}/`))
          );
        });
      if (!inAdditionalDir && isUnsafeRelativePath(path)) {
        throw makeError("invalid_path", `Path escapes workspace: '${path}'`);
      }
      const normalized = normalizePath(path);
      const entry = fileContents.get(normalized) ?? fileContents.get(path);
      if (!entry) {
        const sample = getMockImageSample(normalized);
        if (sample) {
          return sample;
        }
        throw makeError("not_found", `File '${path}' not found`);
      }
      if (entry.binary) {
        return { binary: true, size: entry.size, scope: "workspace" };
      }
      return {
        text: entry.text ?? "",
        binary: false,
        size: entry.size,
        scope: "workspace",
      };
    },

    fileReadExternal: async (taskId, path): Promise<FileReadResult> => {
      requireTask(taskId);
      const normalized = path.replace(/\\/g, "/").trim();
      const lower = normalized.toLowerCase();
      if (
        !normalized ||
        normalized.split("/").includes("..") ||
        /(^|\/)(\.ssh|\.aws|\.gnupg|\.kube|\.codex|\.git)(\/|$)|(^|\/)(\.env($|\.(?!example$|sample$|template$))|auth\.json$|oauth_creds\.json$|\.credentials\.json$|id_rsa|id_ed25519|.*\.(pem|key|p12|pfx)$)/.test(
          lower,
        )
      ) {
        throw makeError(
          "invalid_path",
          "出于安全限制，不允许预览敏感目录或凭据文件（sensitive_path）。",
        );
      }
      const entry =
        fileContents.get(normalizePath(path)) ?? fileContents.get(path);
      if (entry) {
        if (entry.binary) {
          return {
            binary: true,
            size: entry.size,
            scope: "explicitExternal",
          };
        }
        return {
          text: entry.text ?? "",
          binary: false,
          size: entry.size,
          scope: "explicitExternal",
        };
      }
      const text = `-- External read-only preview (${path})\n`;
      return {
        text,
        binary: false,
        size: text.length,
        scope: "explicitExternal",
      };
    },

    fileRevert: async (taskId, path) => {
      const task = requireTask(taskId);
      if (isUnsafeRelativePath(path)) {
        throw makeError("invalid_path", `Path escapes workspace: '${path}'`);
      }
      const normalized = normalizePath(path);
      const store = diffsByTask.get(taskId);
      if (!store) {
        return;
      }
      store.summaries = store.summaries.filter(
        (item) => normalizePath(item.path) !== normalized,
      );
      delete store.files[normalized];
      task.diffStats = computeDiffStats(store.summaries);
      emitTaskUpdated(task);
    },

    worktreeMerge: async (taskId, strategy?: MergeStrategy) => {
      const task = requireTask(taskId);
      if (!task.worktree) {
        throw makeError("conflict", `Task '${taskId}' does not use a worktree`);
      }
      emitNotification({
        kind: "info",
        taskId,
        message: `模拟合并分支 ${task.worktree.branch}（策略：${strategy ?? "noFf"}）`,
      });
    },

    worktreeDiscard: async (taskId, _deleteBranch?: boolean) => {
      const task = requireTask(taskId);
      const ws = workspaces.get(task.workspaceId);
      task.worktree = null;
      if (ws) {
        task.cwd = ws.path;
      }
      diffsByTask.delete(taskId);
      task.diffStats = { files: 0, additions: 0, deletions: 0 };
      emitTaskUpdated(task);
    },

    worktreeCommit: async (taskId, message) => {
      const task = requireTask(taskId);
      diffsByTask.delete(taskId);
      task.diffStats = { files: 0, additions: 0, deletions: 0 };
      emitTaskUpdated(task);
      emitNotification({
        kind: "info",
        taskId,
        message: `模拟提交改动：${message}`,
      });
    },

    worktreePrune: async (): Promise<WorktreePruneResult> => {
      const localGitRepos = [...workspaces.values()].filter(
        (ws) => !ws.sshHostId && ws.isGit,
      ).length;
      return {
        removedWorktrees: 1,
        prunedRepos: localGitRepos > 0 ? localGitRepos : 2,
        errors: [],
      };
    },

    settingsEnvOverrides: async () => ({ worktreeRootOverride: null }),
    settingsGet: async () => structuredClone(settings),

    settingsSet: async (nextSettings) => {
      const normalized = structuredClone(nextSettings);
      if (typeof normalized.worktreeRoot === "string") {
        const trimmed = normalized.worktreeRoot.trim();
        if (trimmed.length === 0) {
          normalized.worktreeRoot = null;
        } else if (!isValidWorktreeRoot(trimmed)) {
          throw makeError(
            "invalid_path",
            "Worktree 根目录必须为合法的绝对路径，且不能包含 ..",
          );
        } else {
          normalized.worktreeRoot = trimmed;
        }
      } else {
        normalized.worktreeRoot = null;
      }
      normalized.customShortcuts =
        normalized.customShortcuts &&
        typeof normalized.customShortcuts === "object"
          ? { ...normalized.customShortcuts }
          : {};
      settings = normalized;
      savePersistedSettings(settings);
      return structuredClone(settings);
    },

    appExit: async () => {},

    diagnosticsRawLog: async (taskId) => {
      requireTask(taskId);
      return `${MOCK_DIAGNOSTICS_PATHS.rawLogsDir}\\${taskId}.jsonl`;
    },

    diagnosticsPaths: async () => structuredClone(MOCK_DIAGNOSTICS_PATHS),

    diagnosticsOpenDir: async (target: DiagnosticsDirTarget) => {
      const dir =
        target === "logs"
          ? MOCK_DIAGNOSTICS_PATHS.logsDir
          : MOCK_DIAGNOSTICS_PATHS.dataDir;
      emitNotification({
        kind: "info",
        taskId: "",
        message: `模拟打开${target === "logs" ? "日志" : "数据"}目录：${dir}`,
      });
    },

    diagnosticsExport: async () =>
      `${MOCK_DIAGNOSTICS_PATHS.logsDir}\\diagnostics-mock.json`,

    terminalOpen: async (taskId, cols, rows, onOutput) => {
      const task = requireTask(taskId);
      const id = ulid();
      const term: MockTerminal = {
        id,
        taskId,
        cols,
        rows,
        onOutput,
        buffer: "",
        lastWasCarriageReturn: false,
        escapeState: 0,
      };
      terminals.set(id, term);
      onOutput(`PS ${task.cwd}> `);
      return id;
    },

    terminalWrite: async (terminalId, data) => {
      const term = terminals.get(terminalId);
      if (!term) {
        throw makeError("not_found", `Terminal '${terminalId}' not found`);
      }
      const task = tasks.get(term.taskId);
      const cwd = task?.cwd ?? "D:\\proj\\Braid";
      const prompt = () => term.onOutput(`PS ${cwd}> `);
      const execute = () => {
        const cmd = term.buffer.trim();
        term.buffer = "";
        if (cmd.length === 0) {
          term.onOutput("\r\n");
          prompt();
          return;
        }
        const [name] = cmd.split(/\s+/);
        const command = name.toLowerCase();
        if (command === "clear" || command === "cls") {
          term.onOutput("\u001b[2J\u001b[H");
          prompt();
          return;
        }
        let result: string;
        if (command === "help") {
          result =
            "Mock shell 支持：help、pwd、clear、echo <文本>；其余命令回显执行记录。";
        } else if (command === "pwd") {
          result = cwd;
        } else {
          result = `[mock-shell] executed: ${cmd}`;
        }
        term.onOutput(`\r\n${result}\r\n`);
        prompt();
      };

      for (const char of data) {
        if (term.escapeState > 0) {
          // Swallow arrow keys and other CSI sequences instead of echoing them.
          if (term.escapeState === 2) {
            if (/[@-~]/.test(char)) term.escapeState = 0;
          } else if (char === "[") {
            term.escapeState = 2;
          } else {
            term.escapeState = 0;
          }
          continue;
        }
        if (char === "\u001b") {
          term.escapeState = 1;
          continue;
        }
        if (char === "\r") {
          term.lastWasCarriageReturn = true;
          execute();
          continue;
        }
        if (char === "\n") {
          if (term.lastWasCarriageReturn) {
            term.lastWasCarriageReturn = false;
          } else {
            execute();
          }
          continue;
        }
        term.lastWasCarriageReturn = false;
        if (char === "\u007f" || char === "\b") {
          if (term.buffer.length > 0) {
            term.buffer = [...term.buffer].slice(0, -1).join("");
            term.onOutput("\b \b");
          }
          continue;
        }
        if (char === "\u0003") {
          term.buffer = "";
          term.onOutput("^C\r\n");
          prompt();
          continue;
        }
        if (char === "\u000c") {
          term.onOutput("\u001b[2J\u001b[H");
          prompt();
          continue;
        }
        if (char === "\t") {
          term.buffer += "  ";
          term.onOutput("  ");
          continue;
        }
        if (char < " ") continue;
        term.buffer += char;
        term.onOutput(char);
      }
    },

    terminalResize: async (terminalId, cols, rows) => {
      const term = terminals.get(terminalId);
      if (!term) {
        throw makeError("not_found", `Terminal '${terminalId}' not found`);
      }
      term.cols = cols;
      term.rows = rows;
    },

    terminalClose: async (terminalId) => {
      terminals.delete(terminalId);
    },

    scheduleList: async () =>
      sortSchedules(
        [...schedules.values()].map((item) => structuredClone(item)),
      ),

    scheduleCreate: async (input: CreateScheduleInput) => {
      const prompt = input.prompt.trim();
      if (!prompt) {
        throw makeError("invalid_input", "任务说明不能为空");
      }
      const wsRaw = input.workspaceId?.trim() ?? "";
      const workspaceId =
        wsRaw.length === 0 || isScratchWorkspaceId(wsRaw) ? null : wsRaw;
      if (workspaceId) {
        requireWorkspace(workspaceId);
      }
      const rawTime = input.timeOfDay?.trim() || "09:00";
      const parsedTime = parseTimeOfDay(rawTime);
      if (!parsedTime) {
        throw makeError("invalid_input", `时间格式无效：'${rawTime}'`);
      }
      const timeOfDay = `${String(parsedTime[0]).padStart(2, "0")}:${String(parsedTime[1]).padStart(2, "0")}`;
      const now = Date.now();
      const tzOffset = Math.max(
        -840,
        Math.min(840, input.timezoneOffsetMinutes ?? 0),
      );
      const enabled = input.enabled ?? true;
      let daysOfWeek = normalizeDaysOfWeek(input.daysOfWeek);
      if (input.repeatKind === "weekly" && daysOfWeek.length === 0) {
        daysOfWeek = [
          weekdayFromDays(
            Math.floor((now + tzOffset * MS_PER_MINUTE) / MS_PER_DAY),
          ),
        ];
      }
      const intervalMinutes =
        input.repeatKind === "intervalMinutes"
          ? Math.max(5, input.intervalMinutes ?? 60)
          : input.repeatKind === "hourly"
            ? 60
            : input.intervalMinutes != null
              ? Math.max(5, input.intervalMinutes)
              : null;
      if (input.repeatKind === "once" && enabled && input.runAt == null) {
        throw makeError("invalid_input", "一次性定时任务需要指定运行时间");
      }
      const schedule: ScheduledTask = {
        id: ulid(),
        title: deriveScheduleTitle(input.title, prompt),
        prompt,
        workspaceId,
        provider: input.provider?.trim() || null,
        model: input.model?.trim() || null,
        effort: input.effort ?? null,
        approvalPolicy: input.approvalPolicy ?? "ask",
        repeatKind: input.repeatKind,
        timeOfDay,
        daysOfWeek,
        intervalMinutes,
        runAt: input.runAt ?? null,
        timezoneOffsetMinutes: tzOffset,
        enabled,
        notifyMode: input.notifyMode ?? "important",
        newChatEachRun: input.newChatEachRun ?? true,
        lastTaskId: null,
        lastRunAt: null,
        lastRunStatus: null,
        nextRunAt: null,
        createdAt: now,
        updatedAt: now,
      };
      schedule.nextRunAt = computeMockNextRunAt(schedule, now);
      schedules.set(schedule.id, schedule);
      scheduleRuns.set(schedule.id, []);
      emitScheduleUpdated(schedule);
      return structuredClone(schedule);
    },

    scheduleUpdate: async (scheduleId: string, patch: UpdateSchedulePatch) => {
      const schedule = requireSchedule(scheduleId);
      if (patch.prompt !== undefined && patch.prompt !== null) {
        const trimmed = patch.prompt.trim();
        if (!trimmed) {
          throw makeError("invalid_input", "任务说明不能为空");
        }
        schedule.prompt = trimmed;
      }
      if (patch.title !== undefined && patch.title !== null) {
        schedule.title = deriveScheduleTitle(patch.title, schedule.prompt);
      }
      if (patch.workspaceId !== undefined) {
        const wsRaw = patch.workspaceId?.trim() ?? "";
        const wsId =
          wsRaw.length === 0 || isScratchWorkspaceId(wsRaw) ? null : wsRaw;
        if (wsId) requireWorkspace(wsId);
        schedule.workspaceId = wsId;
      }
      if (patch.provider !== undefined) {
        schedule.provider = patch.provider?.trim() || null;
      }
      if (patch.model !== undefined) {
        schedule.model = patch.model?.trim() || null;
      }
      if (patch.effort !== undefined) {
        schedule.effort = patch.effort ?? null;
      }
      if (patch.approvalPolicy !== undefined && patch.approvalPolicy !== null) {
        schedule.approvalPolicy = patch.approvalPolicy;
      }
      if (patch.repeatKind !== undefined && patch.repeatKind !== null) {
        schedule.repeatKind = patch.repeatKind;
      }
      if (patch.timeOfDay !== undefined && patch.timeOfDay !== null) {
        const parsed = parseTimeOfDay(patch.timeOfDay);
        if (!parsed) {
          throw makeError(
            "invalid_input",
            `时间格式无效：'${patch.timeOfDay}'`,
          );
        }
        schedule.timeOfDay = `${String(parsed[0]).padStart(2, "0")}:${String(parsed[1]).padStart(2, "0")}`;
      }
      if (patch.daysOfWeek !== undefined && patch.daysOfWeek !== null) {
        schedule.daysOfWeek = normalizeDaysOfWeek(patch.daysOfWeek);
      }
      if (patch.intervalMinutes !== undefined) {
        schedule.intervalMinutes =
          patch.intervalMinutes != null
            ? Math.max(5, patch.intervalMinutes)
            : null;
      }
      if (patch.runAt !== undefined) {
        schedule.runAt = patch.runAt ?? null;
      }
      if (
        patch.timezoneOffsetMinutes !== undefined &&
        patch.timezoneOffsetMinutes !== null
      ) {
        schedule.timezoneOffsetMinutes = Math.max(
          -840,
          Math.min(840, patch.timezoneOffsetMinutes),
        );
      }
      if (patch.enabled !== undefined && patch.enabled !== null) {
        schedule.enabled = patch.enabled;
      }
      if (patch.notifyMode !== undefined && patch.notifyMode !== null) {
        schedule.notifyMode = patch.notifyMode;
      }
      if (patch.newChatEachRun !== undefined && patch.newChatEachRun !== null) {
        schedule.newChatEachRun = patch.newChatEachRun;
      }
      const now = Date.now();
      if (
        schedule.repeatKind === "weekly" &&
        schedule.daysOfWeek.length === 0
      ) {
        schedule.daysOfWeek = [
          weekdayFromDays(
            Math.floor(
              (now + schedule.timezoneOffsetMinutes * MS_PER_MINUTE) /
                MS_PER_DAY,
            ),
          ),
        ];
      }
      if (schedule.repeatKind === "intervalMinutes") {
        schedule.intervalMinutes = Math.max(5, schedule.intervalMinutes ?? 60);
      }
      if (
        schedule.repeatKind === "once" &&
        schedule.enabled &&
        schedule.runAt === null
      ) {
        throw makeError("invalid_input", "一次性定时任务需要指定运行时间");
      }
      schedule.nextRunAt = computeMockNextRunAt(schedule, now);
      schedule.updatedAt = now;
      emitScheduleUpdated(schedule);
      return structuredClone(schedule);
    },

    scheduleDelete: async (scheduleId: string) => {
      requireSchedule(scheduleId);
      schedules.delete(scheduleId);
      scheduleRuns.delete(scheduleId);
      emitScheduleDeleted(scheduleId);
    },

    scheduleRunNow: async (scheduleId: string) => {
      const schedule = requireSchedule(scheduleId);
      const startedAt = Date.now();
      const run: ScheduledTaskRun = {
        id: ulid(),
        scheduleId: schedule.id,
        taskId: null,
        triggeredBy: "manual",
        status: "running",
        error: null,
        startedAt,
        finishedAt: null,
      };
      const existingRuns = scheduleRuns.get(schedule.id) ?? [];
      existingRuns.unshift(run);
      scheduleRuns.set(schedule.id, existingRuns);
      schedule.lastRunAt = startedAt;
      schedule.lastRunStatus = "running";
      schedule.updatedAt = startedAt;
      emitScheduleUpdated(schedule);

      try {
        let taskId: TaskId;
        const reusableTask =
          !schedule.newChatEachRun && schedule.lastTaskId
            ? tasks.get(schedule.lastTaskId)
            : undefined;
        if (reusableTask && !reusableTask.archived) {
          await mockApi.taskPrompt(reusableTask.id, [
            { text: { text: schedule.prompt } },
          ]);
          taskId = reusableTask.id;
        } else {
          const ws = schedule.workspaceId
            ? workspaces.get(schedule.workspaceId)
            : undefined;
          const allReady = [...providers.values()].filter((p) => {
            if (p.status !== "ready" || !isProviderEffectivelyEnabled(p.id)) {
              return false;
            }
            if (!ws) {
              const hostId = p.id.startsWith("ssh:")
                ? p.id.split(":")[1]
                : null;
              return !hostId || Boolean(sshHosts.get(hostId)?.enabled);
            }
            return ws.sshHostId
              ? p.id.startsWith(`ssh:${ws.sshHostId}:`)
              : !p.id.startsWith("ssh:");
          });
          const preferredFallback =
            allReady.find((p) => !p.id.startsWith("ssh:")) ?? allReady[0];
          const providerId =
            schedule.provider ??
            ws?.defaultProvider ??
            settings.defaultProvider ??
            preferredFallback?.id ??
            "agy";
          const created = await mockApi.taskCreate({
            workspaceId: ws?.id ?? SCRATCH_WORKSPACE_ID,
            provider: providerId,
            model: schedule.model,
            effort: schedule.effort,
            approvalPolicy: schedule.approvalPolicy,
            useWorktree: false,
            title: schedule.title,
            initialPrompt: [{ text: { text: schedule.prompt } }],
          });
          taskId = created.id;
        }

        const finishedAt = Date.now();
        run.taskId = taskId;
        run.status = "succeeded";
        run.finishedAt = finishedAt;
        schedule.lastTaskId = taskId;
        schedule.lastRunStatus = "succeeded";
        schedule.updatedAt = finishedAt;
        emitScheduleUpdated(schedule);
        if (schedule.notifyMode !== "silent") {
          emitNotification({
            kind: "info",
            taskId,
            message: `定时任务「${schedule.title}」已执行`,
          });
        }
      } catch (err) {
        const finishedAt = Date.now();
        const message =
          err && typeof err === "object" && "message" in err
            ? String((err as { message: unknown }).message)
            : String(err);
        run.status = "failed";
        run.error = message;
        run.finishedAt = finishedAt;
        schedule.lastRunStatus = "failed";
        schedule.updatedAt = finishedAt;
        emitScheduleUpdated(schedule);
      }

      return structuredClone(run);
    },

    scheduleRuns: async (scheduleId: string, limit?: number | null) => {
      requireSchedule(scheduleId);
      const runs = scheduleRuns.get(scheduleId) ?? [];
      const cap = Math.max(1, Math.min(500, limit ?? 50));
      return runs.slice(0, cap).map((item) => structuredClone(item));
    },

    compareList: async () =>
      [...comparisons.values()]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((item) => structuredClone(item)),

    compareGet: async (comparisonId: ComparisonId) => {
      const cmp = comparisons.get(comparisonId);
      if (!cmp) {
        throw makeError("not_found", `Comparison '${comparisonId}' not found`);
      }
      return structuredClone(cmp);
    },

    compareCreate: async (input: CreateComparisonInput) => {
      if (input.candidates.length < 2 || input.candidates.length > 8) {
        throw makeError(
          "conflict",
          "对比至少需要 2 个候选方案，最多支持 8 个。",
        );
      }
      if (input.initialPrompt.length === 0) {
        throw makeError("conflict", "对比提示词不能为空。");
      }
      const isScratch = isScratchWorkspaceId(input.workspaceId);
      const ws = isScratch
        ? scratchWorkspace
        : requireWorkspace(input.workspaceId);
      if (input.useWorktree && (isScratch || !ws.isGit)) {
        throw makeError(
          "conflict",
          "非 Git 工作区不支持独立 worktree 隔离，请关闭 worktree 后发起纯文本对比。",
        );
      }
      for (const candidate of input.candidates) {
        const provider = providers.get(candidate.provider);
        if (!provider || !isProviderEffectivelyEnabled(candidate.provider)) {
          throw makeError(
            "provider_unavailable",
            `Agent '${candidate.provider}' 未注册或已停用。`,
          );
        }
        const remoteHostId = candidate.provider.startsWith("ssh:")
          ? candidate.provider.split(":")[1]
          : null;
        if (
          (!isScratch && remoteHostId !== (ws.sshHostId ?? null)) ||
          (remoteHostId && !requireSshHost(remoteHostId).enabled)
        ) {
          throw makeError(
            "conflict",
            "请选择与工作区位于同一主机的可用 Agent。",
          );
        }
      }

      const firstText = input.initialPrompt.find((block) => "text" in block);
      const rawPrompt =
        firstText && "text" in firstText ? firstText.text.text.trim() : "";
      const title =
        input.title?.trim() ||
        rawPrompt.split(/\r?\n/)[0]?.trim().slice(0, 40) ||
        "多 Agent 对比";
      const promptPreview =
        rawPrompt.replace(/\s+/g, " ").slice(0, 280) || title;
      const baseBranch = input.useWorktree
        ? input.baseBranch?.trim() ||
          workspaceBranches.get(ws.id)?.current ||
          "main"
        : null;

      const createdTasks: Task[] = [];
      const entries: Comparison["entries"] = [];
      try {
        for (let i = 0; i < input.candidates.length; i += 1) {
          const candidate = input.candidates[i];
          const providerInfo = providers.get(candidate.provider);
          const slotLabel =
            candidate.label?.trim() ||
            providerInfo?.displayName ||
            candidate.provider;
          const task = await createTask({
            workspaceId: ws.id,
            provider: candidate.provider,
            model: candidate.model ?? null,
            mode: candidate.mode ?? null,
            effort: candidate.effort ?? null,
            approvalPolicy: input.approvalPolicy,
            useWorktree: input.useWorktree,
            baseBranch,
            title: `${title} · ${slotLabel}`,
            initialPrompt: input.initialPrompt,
          });
          createdTasks.push(task);
          entries.push({
            taskId: task.id,
            position: i,
            label: slotLabel,
          });
        }
      } catch (err) {
        for (const task of createdTasks) {
          await mockApi.taskDelete(task.id).catch(() => undefined);
        }
        throw err;
      }

      const now = Date.now();
      const comparison: Comparison = {
        id: ulid(),
        workspaceId: ws.id,
        title,
        promptPreview,
        baseBranch,
        useWorktree: input.useWorktree,
        status: "active",
        winnerTaskId: null,
        entries,
        createdAt: now,
        updatedAt: now,
      };
      comparisons.set(comparison.id, comparison);
      return structuredClone(comparison);
    },

    compareAdopt: async (
      input: AdoptComparisonInput,
    ): Promise<AdoptComparisonResult> => {
      const cmp = comparisons.get(input.comparisonId);
      if (!cmp) {
        throw makeError(
          "not_found",
          `Comparison '${input.comparisonId}' not found`,
        );
      }
      if (cmp.status !== "active") {
        throw makeError("conflict", "该对比已结束，无法重复采纳。");
      }
      if (!cmp.entries.some((entry) => entry.taskId === input.winnerTaskId)) {
        throw makeError("not_found", "胜出候选任务不属于当前对比。");
      }
      const winner = requireTask(input.winnerTaskId);
      if (
        winner.status === "starting" ||
        winner.status === "running" ||
        winner.status === "awaitingApproval"
      ) {
        throw makeError(
          "conflict",
          "胜出候选仍在运行中，请先停止或等待本轮结束。",
        );
      }

      const warnings: string[] = [];
      if (winner.worktree) {
        await mockApi.worktreeMerge(winner.id, input.mergeStrategy ?? "noFf");
        if (input.cleanupWinnerWorktree) {
          try {
            await mockApi.worktreeDiscard(winner.id, true);
          } catch (err) {
            warnings.push(
              `清理胜出者 worktree 失败：${
                err && typeof err === "object" && "message" in err
                  ? String((err as { message: unknown }).message)
                  : String(err)
              }`,
            );
          }
        }
      }

      for (const entry of cmp.entries) {
        if (entry.taskId === winner.id) continue;
        const loser = tasks.get(entry.taskId);
        if (!loser) continue;
        if (input.discardLosers) {
          if (
            loser.status === "starting" ||
            loser.status === "running" ||
            loser.status === "awaitingApproval"
          ) {
            await mockApi.taskCancel(loser.id).catch(() => undefined);
          }
          if (loser.worktree) {
            try {
              await mockApi.worktreeDiscard(loser.id, true);
            } catch (err) {
              warnings.push(
                `清理落选者 ${entry.label} 的 worktree 失败：${
                  err && typeof err === "object" && "message" in err
                    ? String((err as { message: unknown }).message)
                    : String(err)
                }`,
              );
            }
          }
        }
        if (input.archiveLosers && !loser.archived) {
          await mockApi.taskUpdate(loser.id, { archived: true });
        }
      }

      cmp.status = "adopted";
      cmp.winnerTaskId = winner.id;
      cmp.updatedAt = Date.now();
      return {
        comparison: structuredClone(cmp),
        warnings,
      };
    },

    compareDiscard: async (
      input: DiscardComparisonInput,
    ): Promise<AdoptComparisonResult> => {
      const cmp = comparisons.get(input.comparisonId);
      if (!cmp) {
        throw makeError(
          "not_found",
          `Comparison '${input.comparisonId}' not found`,
        );
      }
      const warnings: string[] = [];
      for (const entry of cmp.entries) {
        const task = tasks.get(entry.taskId);
        if (!task) continue;
        if (
          task.status === "starting" ||
          task.status === "running" ||
          task.status === "awaitingApproval"
        ) {
          await mockApi.taskCancel(task.id).catch(() => undefined);
        }
        if (task.worktree) {
          try {
            await mockApi.worktreeDiscard(task.id, true);
          } catch (err) {
            warnings.push(
              `清理 ${entry.label} 的 worktree 失败：${
                err && typeof err === "object" && "message" in err
                  ? String((err as { message: unknown }).message)
                  : String(err)
              }`,
            );
          }
        }
        if (input.archiveTasks && !task.archived) {
          await mockApi.taskUpdate(task.id, { archived: true });
        }
      }
      cmp.status = "discarded";
      cmp.winnerTaskId = null;
      cmp.updatedAt = Date.now();
      return {
        comparison: structuredClone(cmp),
        warnings,
      };
    },

    compareDelete: async (
      comparisonId: ComparisonId,
      deleteTasks?: boolean | null,
    ) => {
      const cmp = comparisons.get(comparisonId);
      if (!cmp) {
        throw makeError("not_found", `Comparison '${comparisonId}' not found`);
      }
      const taskIds = cmp.entries.map((entry) => entry.taskId);
      comparisons.delete(comparisonId);
      compareVerifications.delete(comparisonId);
      if (deleteTasks) {
        for (const taskId of taskIds) {
          if (tasks.has(taskId)) {
            await mockApi.taskDelete(taskId);
          }
        }
      }
    },

    compareVerificationSummary: async (
      comparisonId: ComparisonId,
    ): Promise<CompareVerificationReport> => {
      const cmp = comparisons.get(comparisonId);
      if (!cmp) {
        throw makeError("not_found", `Comparison '${comparisonId}' not found`);
      }
      const isScratch = isScratchWorkspaceId(cmp.workspaceId);
      const ws = isScratch ? null : (workspaces.get(cmp.workspaceId) ?? null);
      const isRemote = Boolean(ws?.sshHostId);
      const checkCommand = !isScratch && ws && !isRemote ? "pnpm check" : null;
      const unsupportedReason = isScratch
        ? "纯文本对比没有关联本地项目目录，无法运行 braid.json 验收脚本。"
        : isRemote
          ? "SSH 远程工作区暂不支持本地执行 braid.json 验收脚本。"
          : !ws
            ? "所属工作区不存在。"
            : null;
      const cachedForCmp = compareVerifications.get(comparisonId);

      const candidates: CompareCandidateMetrics[] = cmp.entries
        .slice()
        .sort((a, b) => a.position - b.position)
        .map((entry) => {
          const task = tasks.get(entry.taskId);
          const events = eventsByTask.get(entry.taskId) ?? [];
          let durationMs = 0;
          let hasDuration = false;
          let totalTokens = 0;
          for (const env of events) {
            if (env.event.type === "turnCompleted") {
              hasDuration = true;
              durationMs += env.event.durationMs;
              if (env.event.usage) {
                const input = Math.max(
                  env.event.usage.input,
                  env.event.usage.cached ?? 0,
                );
                totalTokens += input + env.event.usage.output;
              }
            }
          }
          const cached = cachedForCmp?.get(entry.taskId);
          const isActive =
            task &&
            (task.status === "starting" ||
              task.status === "running" ||
              task.status === "awaitingApproval");

          let checkStatus: CompareCandidateCheckStatus = "notRun";
          let skipReason: string | null = null;
          if (cached) {
            checkStatus = cached.checkStatus;
            skipReason = cached.skipReason;
          } else if (unsupportedReason) {
            checkStatus = "unsupported";
            skipReason = unsupportedReason;
          } else if (!task) {
            checkStatus = "skipped";
            skipReason = "关联任务已不存在。";
          } else if (task.archived) {
            checkStatus = "skipped";
            skipReason = "该候选会话已归档，已跳过验收。";
          } else if (isActive) {
            checkStatus = "skipped";
            skipReason = "该候选仍在运行中，请等待本轮结束后再验收。";
          } else if (task.provider.startsWith("ssh:")) {
            checkStatus = "unsupported";
            skipReason = "SSH 远程候选暂不支持本地执行 braid.json 验收脚本。";
          }

          return {
            taskId: entry.taskId,
            provider: task?.provider ?? "unknown",
            model: task?.model ?? null,
            label: entry.label,
            position: entry.position,
            taskStatus: task?.status ?? "disconnected",
            durationMs: hasDuration ? durationMs : null,
            filesChanged: task?.diffStats.files ?? 0,
            additions: task?.diffStats.additions ?? 0,
            deletions: task?.diffStats.deletions ?? 0,
            totalTokens,
            checkStatus,
            checkExitCode: cached?.checkExitCode ?? null,
            checkDurationMs: cached?.checkDurationMs ?? null,
            checkCommand: cached?.checkCommand ?? checkCommand,
            checkSummary: cached?.checkSummary ?? null,
            checkLogTail: cached?.checkLogTail ?? null,
            testsPassed: cached?.testsPassed ?? null,
            testsTotal: cached?.testsTotal ?? null,
            lintWarnings: cached?.lintWarnings ?? null,
            skipReason,
          };
        });

      return {
        comparisonId: cmp.id,
        workspaceId: cmp.workspaceId,
        checkCommand,
        generatedAt: Date.now(),
        candidates,
      };
    },

    compareRunVerification: async (
      comparisonId: ComparisonId,
      candidateTaskIds?: TaskId[] | null,
    ): Promise<CompareVerificationReport> => {
      const cmp = comparisons.get(comparisonId);
      if (!cmp) {
        throw makeError("not_found", `Comparison '${comparisonId}' not found`);
      }
      const requested =
        candidateTaskIds && candidateTaskIds.length > 0
          ? new Set(candidateTaskIds)
          : null;
      if (requested) {
        for (const id of requested) {
          if (!cmp.entries.some((entry) => entry.taskId === id)) {
            throw makeError(
              "not_found",
              `Candidate task '${id}' does not belong to comparison '${comparisonId}'`,
            );
          }
        }
      }

      const isScratch = isScratchWorkspaceId(cmp.workspaceId);
      const ws = isScratch ? null : (workspaces.get(cmp.workspaceId) ?? null);
      const isRemote = Boolean(ws?.sshHostId);
      const checkCommand = !isScratch && ws && !isRemote ? "pnpm check" : null;
      const unsupportedReason = isScratch
        ? "纯文本对比没有关联本地项目目录，无法运行 braid.json 验收脚本。"
        : isRemote
          ? "SSH 远程工作区暂不支持本地执行 braid.json 验收脚本。"
          : !ws
            ? "所属工作区不存在。"
            : null;

      let cacheMap = compareVerifications.get(comparisonId);
      if (!cacheMap) {
        cacheMap = new Map();
        compareVerifications.set(comparisonId, cacheMap);
      }

      for (const entry of cmp.entries) {
        if (requested && !requested.has(entry.taskId)) continue;
        const task = tasks.get(entry.taskId);
        if (unsupportedReason) {
          cacheMap.set(entry.taskId, {
            checkStatus: "unsupported",
            checkExitCode: null,
            checkDurationMs: null,
            checkCommand: null,
            checkSummary: null,
            checkLogTail: null,
            testsPassed: null,
            testsTotal: null,
            lintWarnings: null,
            skipReason: unsupportedReason,
          });
          continue;
        }
        if (!task) {
          cacheMap.set(entry.taskId, {
            checkStatus: "skipped",
            checkExitCode: null,
            checkDurationMs: null,
            checkCommand,
            checkSummary: null,
            checkLogTail: null,
            testsPassed: null,
            testsTotal: null,
            lintWarnings: null,
            skipReason: "关联任务已不存在。",
          });
          continue;
        }
        if (task.archived) {
          cacheMap.set(entry.taskId, {
            checkStatus: "skipped",
            checkExitCode: null,
            checkDurationMs: null,
            checkCommand,
            checkSummary: null,
            checkLogTail: null,
            testsPassed: null,
            testsTotal: null,
            lintWarnings: null,
            skipReason: "该候选会话已归档，已跳过验收。",
          });
          continue;
        }
        if (
          task.status === "starting" ||
          task.status === "running" ||
          task.status === "awaitingApproval"
        ) {
          cacheMap.set(entry.taskId, {
            checkStatus: "skipped",
            checkExitCode: null,
            checkDurationMs: null,
            checkCommand,
            checkSummary: null,
            checkLogTail: null,
            testsPassed: null,
            testsTotal: null,
            lintWarnings: null,
            skipReason: "该候选仍在运行中，请等待本轮结束后再验收。",
          });
          continue;
        }
        if (task.provider.startsWith("ssh:")) {
          cacheMap.set(entry.taskId, {
            checkStatus: "unsupported",
            checkExitCode: null,
            checkDurationMs: null,
            checkCommand: null,
            checkSummary: null,
            checkLogTail: null,
            testsPassed: null,
            testsTotal: null,
            lintWarnings: null,
            skipReason: "SSH 远程候选暂不支持本地执行 braid.json 验收脚本。",
          });
          continue;
        }

        const shouldFail =
          task.id === "task-cmp-agy" && !repairedCompareTasks.has(task.id);
        if (shouldFail) {
          cacheMap.set(entry.taskId, {
            checkStatus: "failed",
            checkExitCode: 1,
            checkDurationMs: 1420,
            checkCommand,
            checkSummary: "3/4 tests passed · 1 warning",
            checkLogTail:
              'FAIL tests/otp-verify.spec.ts\n  × rejects expired OTP code after 30s window\n    Expected: "expired_otp"\n    Received: "invalid_otp"\n\nTests  1 failed | 3 passed (4)\nFound 1 warning.',
            testsPassed: 3,
            testsTotal: 4,
            lintWarnings: 1,
            skipReason: null,
          });
        } else {
          cacheMap.set(entry.taskId, {
            checkStatus: "passed",
            checkExitCode: 0,
            checkDurationMs: 940 + entry.position * 110,
            checkCommand,
            checkSummary: "5/5 tests passed",
            checkLogTail:
              "PASS tests/otp-verify.spec.ts (5 passed)\nChecked 12 files in 48ms. No fixes applied.",
            testsPassed: 5,
            testsTotal: 5,
            lintWarnings: 0,
            skipReason: null,
          });
        }
      }

      return mockApi.compareVerificationSummary(comparisonId);
    },

    onTaskEvent: (callback): Unsubscribe => {
      taskEventListeners.add(callback);
      return () => {
        taskEventListeners.delete(callback);
      };
    },

    onTaskUpdated: (callback): Unsubscribe => {
      taskUpdatedListeners.add(callback);
      return () => {
        taskUpdatedListeners.delete(callback);
      };
    },

    onProviderUpdated: (callback): Unsubscribe => {
      providerUpdatedListeners.add(callback);
      return () => {
        providerUpdatedListeners.delete(callback);
      };
    },

    onNotification: (callback): Unsubscribe => {
      notificationListeners.add(callback);
      return () => {
        notificationListeners.delete(callback);
      };
    },

    onScheduleUpdated: (callback): Unsubscribe => {
      scheduleUpdatedListeners.add(callback);
      return () => {
        scheduleUpdatedListeners.delete(callback);
      };
    },

    onScheduleDeleted: (callback): Unsubscribe => {
      scheduleDeletedListeners.add(callback);
      return () => {
        scheduleDeletedListeners.delete(callback);
      };
    },
    customAcpProviderList: async () => structuredClone([...customAcp.values()]),
    customAcpProviderSave: async (input) => {
      const config = normalizeCustomAcp(input);
      if (config.sshHostId) {
        if (!sshHosts.has(config.sshHostId)) {
          throw makeError(
            "not_found",
            `指定的 SSH 主机「${config.sshHostId}」不存在，请先添加 SSH 主机。`,
          );
        }
        if (!isValidRemoteCommand(config.command)) {
          throw makeError(
            "invalid_path",
            "远端可执行命令须为命令名或 POSIX 绝对路径，不能包含 .. 或控制字符。",
          );
        }
      }
      const id = customAcpProviderId(config.id, config.sshHostId);
      const previous = customAcp.get(config.id);
      const previousId = previous
        ? customAcpProviderId(previous.id, previous.sshHostId)
        : null;
      if (previousId && previousId !== id) {
        ensureCustomIdle(previousId, "修改运行位置");
      }
      if (
        previous &&
        (previous.command !== config.command ||
          previous.processMode !== config.processMode ||
          (previous.sshHostId ?? null) !== (config.sshHostId ?? null) ||
          JSON.stringify(previous.args) !== JSON.stringify(config.args) ||
          JSON.stringify(previous.env) !== JSON.stringify(config.env))
      ) {
        ensureCustomIdle(id, "修改启动配置");
      }
      const settings =
        providerConfigs.get(previousId ?? id) ?? defaultProviderConfig();
      if (previousId && previousId !== id) {
        providers.delete(previousId);
        seedProviders.delete(previousId);
        delete seed.modelsByProvider[previousId];
        providerConfigs.delete(previousId);
      }
      providerConfigs.set(id, {
        ...settings,
        enabled: config.enabled,
        processMode: config.processMode,
      });
      savePersistedProviderConfigs(providerConfigs);
      const info = putCustomAcp(config);
      persistCustomAcp();
      emitProviderUpdated(info);
      return structuredClone(config);
    },
    customAcpProviderDelete: async (slug) => {
      const validated = customAcpSlug(slug);
      const existing = customAcp.get(validated);
      const id = customAcpProviderId(validated, existing?.sshHostId);
      ensureCustomIdle(id, "删除该自定义 Agent");
      customAcp.delete(validated);
      providers.delete(id);
      seedProviders.delete(id);
      delete seed.modelsByProvider[id];
      providerConfigs.delete(id);
      savePersistedProviderConfigs(providerConfigs);
      persistCustomAcp();
    },
    usageAnalytics: async (query) =>
      buildMockUsageAnalyticsReport(
        query,
        [...usageSubscriptions.values()],
        [...workspaces.values()],
      ),
    usageSubscriptionList: async () =>
      structuredClone([...usageSubscriptions.values()]),
    usageSubscriptionSave: async (input) => {
      const normalized = normalizeMockUsageSubscription(input);
      usageSubscriptions.set(normalized.id, normalized);
      persistUsageSubscriptions();
      return structuredClone(normalized);
    },
    usageSubscriptionDelete: async (id) => {
      const key = id.trim();
      if (!usageSubscriptions.delete(key)) {
        throw makeError("not_found", `Usage subscription '${key}' not found`);
      }
      persistUsageSubscriptions();
    },
    usageCycleList: async (subscriptionId) => {
      const key = (subscriptionId ?? "").trim();
      return structuredClone(
        [...usageCycles.values()]
          .filter((rec) => !key || rec.subscriptionId === key)
          .sort(
            (a, b) =>
              b.periodStartMs - a.periodStartMs || b.updatedAt - a.updatedAt,
          ),
      );
    },
    usageCycleSave: async (input) => {
      const normalized = normalizeMockUsageCycle(
        input,
        usageCycles.get((input.id ?? "").trim()),
      );
      usageCycles.set(normalized.id, normalized);
      persistUsageCycles();
      return structuredClone(normalized);
    },
    usageCycleDelete: async (id) => {
      const key = id.trim();
      if (!usageCycles.delete(key)) {
        throw makeError("not_found", `Usage cycle '${key}' not found`);
      }
      persistUsageCycles();
    },
    usageCycleEstimateTokens: async (query) => {
      const sub = usageSubscriptions.get(query.subscriptionId.trim());
      if (!sub) {
        throw makeError(
          "not_found",
          `Usage subscription '${query.subscriptionId}' not found`,
        );
      }
      if (query.toMs < query.fromMs) {
        throw makeError("conflict", "Cycle end must not precede cycle start.");
      }
      return estimateMockCycleTokens(sub, query, [...workspaces.values()]);
    },
    usageCycleObservedQuota: async (query) => {
      const sub = usageSubscriptions.get(query.subscriptionId.trim());
      if (!sub) {
        throw makeError(
          "not_found",
          `Usage subscription '${query.subscriptionId}' not found`,
        );
      }
      if (query.toMs < query.fromMs) {
        throw makeError("conflict", "Cycle end must not precede cycle start.");
      }
      const matchesSubProvider = (providerId: string) => {
        if (sub.providers.length === 0) return true;
        const canon = providerId.startsWith("ssh:")
          ? providerId.split(":").slice(2).join(":")
          : providerId;
        return sub.providers.some((p) => {
          const pCanon = p.startsWith("ssh:")
            ? p.split(":").slice(2).join(":")
            : p;
          return p === providerId || (sub.includeRemote && canon === pCanon);
        });
      };
      let best: {
        usedPercent: number;
        observedAtMs: number;
        resetsAtMs: number | null;
        label: string | null;
        source: string;
      } | null = null;
      const spanMs = Math.max(
        60_000,
        query.windowHours
          ? query.windowHours * 3_600_000
          : query.toMs - query.fromMs,
      );
      const toleranceMs = Math.min(600_000, Math.max(120_000, spanMs * 0.05));
      for (const [taskId, envelopes] of eventsByTask.entries()) {
        const task = tasks.get(taskId);
        if (!task || !matchesSubProvider(task.provider)) continue;
        for (const env of envelopes) {
          if (env.event.type !== "usageUpdated") continue;
          const observedAtMs = env.event.usage.fetchedAt || env.ts;
          if (observedAtMs < query.fromMs || observedAtMs > query.toMs) {
            continue;
          }
          for (const item of env.event.usage.items) {
            if (item.usedPercent == null) continue;
            if (
              item.resetsAt != null &&
              item.resetsAt > query.fromMs + spanMs + toleranceMs
            ) {
              continue;
            }
            if (!best || observedAtMs >= best.observedAtMs) {
              best = {
                usedPercent: Math.round(item.usedPercent * 10) / 10,
                observedAtMs,
                resetsAtMs: item.resetsAt ?? null,
                label: item.label || null,
                source: "braid",
              };
            }
          }
        }
      }
      return best;
    },
    workspaceProjectConfig: async (taskId) => {
      const task = requireTask(taskId);
      const ws = workspaces.get(task.workspaceId);
      const isWorkflowTask = [...workflows.values()].some((run) =>
        run.stages.some((st) => st.taskId === taskId),
      );
      if (
        !task.worktree &&
        taskId !== "task-idle-unread" &&
        !(isWorkflowTask && ws && !ws.sshHostId && !isScratchWorkspaceId(ws.id))
      ) {
        return null;
      }
      return {
        sha256: "a".repeat(64),
        setupCommand: "pnpm install --frozen-lockfile",
        dev: { command: "pnpm dev", previewUrl: "http://localhost:5173" },
        checkCommand: "pnpm check",
      };
    },
    workspaceRunScript: async (taskId, kind, sha256) => {
      if ((await mockApi.workspaceProjectConfig(taskId))?.sha256 !== sha256)
        throw makeError("conflict", "braid.json changed");
      return kind === "setup"
        ? {
            exitCode: 0,
            durationMs: 850,
            output: "Packages installed",
            truncated: false,
          }
        : {
            exitCode: 1,
            durationMs: 1310,
            output: "FAIL tests/login.spec.ts — expected 200, received 401",
            truncated: false,
          };
    },
    taskGithubStatus: async (taskId) => {
      const task = requireTask(taskId);
      const pr = mockPrs.get(taskId);
      const existing = taskId === "task-idle-unread" || Boolean(pr);
      return {
        target: {
          repository: "demo/braid",
          branch: task.worktree?.branch ?? "feature/login",
          head: "ab12cd3".padEnd(40, "0"),
        },
        availability: existing ? "ready" : "noPr",
        commits: mockPushed.has(taskId) ? [] : ["ab12cd3 Update login flow"],
        title: pr?.title ?? (existing ? task.title : ""),
        number: existing ? 42 : null,
        url: existing ? "https://github.com/demo/braid/pull/42" : "",
        draft: pr?.draft ?? false,
        state: existing ? "OPEN" : "",
        reviewDecision: existing ? "CHANGES_REQUESTED" : null,
        checks: existing
          ? [
              { name: "Vitest", status: "FAILURE", runId: "123" },
              { name: "Lint", status: "SUCCESS", runId: "124" },
            ]
          : [],
        comments: existing
          ? [
              {
                path: "src/auth/login.ts",
                line: 14,
                author: "reviewer",
                body: "Handle expired sessions.",
              },
            ]
          : [],
        reviewsAvailable: existing,
      };
    },
    taskGithubCheckLog: async (taskId, _target, runId) => {
      requireTask(taskId);
      return {
        output: `Run ${runId} · FAIL login.spec.ts — received 401`,
        truncated: false,
      };
    },
    taskGitPush: async (taskId, target) => {
      requireTask(taskId);
      mockPushed.add(taskId);
      return { branch: target.branch };
    },
    taskGithubCreatePr: async (taskId, input) => {
      requireTask(taskId);
      mockPrs.set(taskId, input);
      return { url: "https://github.com/demo/braid/pull/42" };
    },
    gitDraftGenerate: async (input: GitDraftInput): Promise<GitDraftResult> => {
      const task = requireTask(input.taskId);
      if (task.archived) {
        throw makeError(
          "conflict",
          "Archived task does not support Git draft generation",
        );
      }
      const store = diffsByTask.get(task.id);
      const summaries = store?.summaries ?? [];
      if (summaries.length === 0) {
        throw makeError(
          "conflict",
          "No changes or pending commits to draft from",
        );
      }
      const language = input.language?.trim().toLowerCase().startsWith("en")
        ? "en"
        : "zh";
      const safeFiles = summaries.filter(
        (item) => !isSensitiveGitDraftPath(item.path),
      );
      const additions = safeFiles.reduce(
        (sum, item) => sum + item.additions,
        0,
      );
      const deletions = safeFiles.reduce(
        (sum, item) => sum + item.deletions,
        0,
      );
      const prefix = inferMockGitDraftPrefix(safeFiles, deletions > additions);
      const summary =
        task.title.trim() ||
        (language === "en" ? "update workspace changes" : "更新工作区改动");
      const title = `${prefix}: ${summary}`;
      const fileLines = safeFiles.slice(0, 12).map((item) => {
        const letter =
          item.change === "added"
            ? "A"
            : item.change === "deleted"
              ? "D"
              : typeof item.change === "object"
                ? "R"
                : "M";
        return `- \`${item.path}\` (${letter} +${item.additions} −${item.deletions})`;
      });
      const totalDiffChars = Object.values(store?.files ?? {}).reduce(
        (sum, file) => sum + (file.unified?.length ?? 0),
        0,
      );
      const truncatedDiff = totalDiffChars > 16 * 1024;
      const body =
        input.kind === "pr"
          ? language === "en"
            ? [
                "## Summary",
                "",
                `${summary}.`,
                "",
                "## Key Changes",
                "",
                `- Changed files: ${safeFiles.length} (+${additions} −${deletions})`,
                ...(fileLines.length > 0
                  ? ["", "## Changed Files", "", ...fileLines]
                  : []),
                "",
                "## Verification",
                "",
                "- [ ] Run relevant unit tests",
                "- [ ] Run lint, typecheck, and build",
              ].join("\n")
            : [
                "## 变更概述",
                "",
                `${summary}。`,
                "",
                "## 主要变更",
                "",
                `- 改动文件：${safeFiles.length} 个（+${additions} −${deletions}）`,
                ...(fileLines.length > 0
                  ? ["", "## 改动文件", "", ...fileLines]
                  : []),
                "",
                "## 验证检查",
                "",
                "- [ ] 运行相关单元测试",
                "- [ ] 运行 lint、类型检查与构建",
              ].join("\n")
          : language === "en"
            ? [
                `Summary: ${summary}`,
                "",
                `- Changed files: ${safeFiles.length} (+${additions} −${deletions})`,
                ...fileLines,
              ].join("\n")
            : [
                `变更摘要：${summary}`,
                "",
                `- 改动文件：${safeFiles.length} 个（+${additions} −${deletions}）`,
                ...fileLines,
              ].join("\n");
      await new Promise((resolve) => setTimeout(resolve, 180 / speed));
      return {
        kind: input.kind,
        title,
        body,
        mode: "heuristic",
        provider: null,
        model: null,
        fileCount: summaries.length,
        truncatedDiff,
      };
    },
    voiceConfigGet: async () => structuredClone(voiceConfig),
    voiceConfigSet: async (input) => {
      voiceConfig = normalizeMockVoiceConfig(input);
      persistVoiceConfig();
      return structuredClone(voiceConfig);
    },
    voiceProbe: async (candidate) =>
      probeMockVoiceConfig(candidate ?? voiceConfig),
    voiceTranscribe: async (input) => transcribeMockVoice(voiceConfig, input),
    taskStartIndependentReview: async (
      input: StartIndependentReviewInput,
    ): Promise<Task> => {
      const source = requireTask(input.sourceTaskId);
      if (source.archived) {
        throw makeError(
          "conflict",
          "已归档任务无法发起独立审阅，请先取消归档。",
        );
      }
      if (isScratchWorkspaceId(source.workspaceId)) {
        throw makeError(
          "conflict",
          "自由聊天没有关联项目目录，无法发起独立代码审阅。",
        );
      }
      const workspace = requireWorkspace(source.workspaceId);
      const hasGit = workspace.isGit || source.worktree !== null;
      if (input.scope === "baseBranch" && !hasGit) {
        throw makeError(
          "conflict",
          "当前工作区不是 Git 仓库，无法按基线分支对比审阅。",
        );
      }
      const sourceDiff = diffsByTask.get(source.id);
      const changedFiles = sourceDiff ? sourceDiff.summaries : [];
      if (
        !hasGit &&
        changedFiles.length === 0 &&
        source.diffStats.files === 0
      ) {
        throw makeError(
          "conflict",
          "当前任务不在 Git 仓库中且暂无可审阅的文件改动。",
        );
      }

      const sourceHost =
        workspace.sshHostId ??
        parseRemoteProviderId(source.provider)?.hostId ??
        null;
      const resolveProviderInfo = (
        id: ProviderId,
      ): ProviderInfo | undefined => {
        const remote = parseRemoteProviderId(id);
        if (remote) {
          const host = sshHosts.get(remote.hostId);
          if (!host?.enabled) return undefined;
          return remote.isCustomAcp
            ? providers.get(id)
            : (buildRemoteProviderInfo(host, remote.kind) ?? undefined);
        }
        return seedProviders.get(id) ?? providers.get(id);
      };

      let reviewerId = input.reviewerProvider?.trim() || "";
      if (reviewerId) {
        const remote = parseRemoteProviderId(reviewerId);
        if ((remote?.hostId ?? null) !== sourceHost) {
          throw makeError("conflict", "请选择与工作区位于同一主机的 Agent。");
        }
        if (!isProviderEffectivelyEnabled(reviewerId)) {
          throw makeError("conflict", "所选审阅 Agent 已停用。");
        }
        const info = resolveProviderInfo(reviewerId);
        if (info?.status !== "ready") {
          throw makeError(
            "provider_unavailable",
            "所选审阅 Agent 当前不可用。",
          );
        }
      } else {
        const preferred = sourceHost ? `ssh:${sourceHost}:codex` : "codex";
        const preferredInfo = isProviderEffectivelyEnabled(preferred)
          ? resolveProviderInfo(preferred)
          : undefined;
        if (preferredInfo?.status === "ready") {
          reviewerId = preferred;
        } else {
          const allCandidates = [
            ...seedProviders.values(),
            ...providers.values(),
          ];
          const readySameHost = allCandidates.find((p) => {
            if (p.status !== "ready" || !isProviderEffectivelyEnabled(p.id)) {
              return false;
            }
            const remote = parseRemoteProviderId(p.id);
            return (remote?.hostId ?? null) === sourceHost;
          });
          if (!readySameHost) {
            throw makeError(
              "provider_unavailable",
              "未找到与源任务位于同一主机且已就绪的审阅 Agent。",
            );
          }
          reviewerId = readySameHost.id;
        }
      }

      const lastTurn = [...(eventsByTask.get(source.id) ?? [])]
        .reverse()
        .find(({ event }) => event.type === "turnStarted");
      const now = Date.now();
      const reviewId = ulid();
      const models =
        seed.modelsByProvider[providerKind(reviewerId)] ??
        seed.modelsByProvider.mock;
      const reviewTitle = source.title.startsWith("审阅 · ")
        ? source.title
        : `审阅 · ${source.title}`;
      const reviewTask: Task = {
        id: reviewId,
        workspaceId: source.workspaceId,
        title: reviewTitle,
        provider: reviewerId,
        model:
          input.model?.trim() ||
          models.find((m) => m.isDefault)?.id ||
          models[0]?.id ||
          null,
        mode: null,
        effort: input.effort ?? null,
        approvalPolicy: "ask",
        status: "idle",
        unread: false,
        cwd: source.cwd,
        worktree: source.worktree ? structuredClone(source.worktree) : null,
        parent: {
          taskId: source.id,
          kind: "handoff",
          turnId: lastTurn?.turnId ?? null,
        },
        providerSessionId: `mock-review-${reviewId.slice(-6)}`,
        diffStats: structuredClone(source.diffStats),
        pinned: false,
        archived: false,
        createdAt: now,
        updatedAt: now,
        lastEventSeq: 0,
      };
      tasks.set(reviewId, reviewTask);
      eventsByTask.set(reviewId, []);
      if (sourceDiff) {
        diffsByTask.set(reviewId, structuredClone(sourceDiff));
      }
      emitSessionStartup(reviewTask);

      const scopeText =
        input.scope === "baseBranch"
          ? `对比基线分支 ${input.baseBranch?.trim() || source.worktree?.baseBranch || "main"}`
          : "当前未提交改动";
      const focusLine = input.focusNote?.trim()
        ? `\n重点关注：${input.focusNote.trim()}`
        : "";
      const promptText = `独立代码审阅（${scopeText}）· 源任务：${source.title}${focusLine}`;
      const turnId = ulid();
      const itemId = `review-msg-${reviewId.slice(-6)}`;
      const sampleFile = changedFiles[0]?.path ?? "src/auth/login.ts";
      const secondFile = changedFiles[1]?.path ?? "src/auth/otp.ts";
      const reviewBody = [
        `已完成对「${source.title}」的独立代码审阅（${scopeText}）：`,
        "",
        `1. [严重] \`${sampleFile}:42\` 缺少空值与边界校验 — 建议在入口处显式校验输入并补充错误分支单测。`,
        `2. [重要] \`${secondFile}:18\` 异步状态更新未处理竞态取消 — 建议使用取消标记避免过期响应覆盖最新状态。`,
        `3. [建议] \`${sampleFile}:76\` 可提取重复的格式化辅助函数以提升可读性。`,
      ].join("\n");

      emitTaskEvent(reviewTask, turnId, {
        type: "turnStarted",
        turnId,
        content: [{ text: { text: promptText } }],
      });
      emitTaskEvent(reviewTask, turnId, {
        type: "messageDelta",
        itemId,
        text: reviewBody,
      });
      emitTaskEvent(reviewTask, turnId, {
        type: "messageDone",
        itemId,
      });
      emitTaskEvent(reviewTask, turnId, {
        type: "turnCompleted",
        turnId,
        stopReason: "endTurn",
        usage: null,
        durationMs: 420,
      });
      reviewTask.status = "idle";
      emitTaskUpdated(reviewTask);
      return structuredClone(reviewTask);
    },
    taskCliResumeInfo: async (taskId: TaskId): Promise<TaskCliResumeInfo> => {
      const task = requireTask(taskId);
      return buildMockCliResumeInfo(task);
    },
    taskDetachForCli: async (taskId: TaskId): Promise<TaskCliResumeInfo> =>
      detachMockTaskForCli(taskId),
    taskOpenInExternalTerminal: async (taskId: TaskId): Promise<void> => {
      detachMockTaskForCli(taskId);
    },
    workflowList: async (): Promise<WorkflowRun[]> => {
      const list = [...workflows.values()].map((run) => {
        syncMockWorkflowRun(run);
        return structuredClone(run);
      });
      list.sort(
        (a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id),
      );
      return list;
    },
    workflowCreate: async (
      input: CreateWorkflowRunInput,
    ): Promise<WorkflowRun> => {
      const goal = input.goal.trim();
      if (!goal) {
        throw makeError(
          "conflict",
          "协作目标不能为空，请先描述需要完成的任务。",
        );
      }
      if (!input.stages.length) {
        throw makeError("conflict", "协作流水线至少需要包含一个阶段。");
      }
      const isScratch = isScratchWorkspaceId(input.workspaceId);
      const ws = isScratch
        ? scratchWorkspace
        : requireWorkspace(input.workspaceId);

      const sourceTaskId = input.sourceTaskId?.trim() || null;
      let sourceTask: Task | null = null;
      if (sourceTaskId) {
        const found = tasks.get(sourceTaskId);
        if (!found) {
          throw makeError("not_found", `源会话任务 '${sourceTaskId}' 不存在。`);
        }
        if (found.archived) {
          throw makeError(
            "conflict",
            "已归档的会话不能直接转入跨 Agent 协作流，请先取消归档。",
          );
        }
        if (isMockTaskActive(found)) {
          throw makeError(
            "conflict",
            "源会话正在运行或等待审批，请等待本轮结束后再转入协作流。",
          );
        }
        if (found.status === "failed" || found.status === "cancelled") {
          throw makeError(
            "conflict",
            "源会话处于失败或已取消状态，请先完成有效轮次后再转入协作流。",
          );
        }
        const sourceWsId = isScratchWorkspaceId(found.workspaceId)
          ? scratchWorkspace.id
          : found.workspaceId;
        if (sourceWsId !== ws.id) {
          throw makeError(
            "conflict",
            "源会话与目标协作工作区不一致，请选择源会话所属的工作区。",
          );
        }
        sourceTask = found;
      }

      const seenIds = new Set<string>();
      const normalizedSpecs: WorkflowStageSpec[] = input.stages.map((spec) => {
        const id = spec.id.trim();
        if (!id || seenIds.has(id)) {
          throw makeError("conflict", `阶段 ID '${id}' 无效或重复。`);
        }
        seenIds.add(id);
        const readOnly = spec.readOnly ?? null;
        const normalizedUseWorktree =
          readOnly === true && spec.useWorktree === true
            ? false
            : (spec.useWorktree ?? null);
        return {
          ...spec,
          id,
          role: spec.role.trim() || "custom",
          title: spec.title.trim() || id,
          provider: spec.provider.trim(),
          model: spec.model?.trim() || null,
          effort: spec.effort ?? null,
          dependsOn: [
            ...new Set(spec.dependsOn.map((d) => d.trim()).filter(Boolean)),
          ],
          parallelGroup: spec.parallelGroup?.trim() || null,
          promptTemplate: spec.promptTemplate.trim(),
          readOnly,
          useWorktree: normalizedUseWorktree,
        };
      });

      const firstEntryIdx = normalizedSpecs.findIndex(
        (spec) => spec.dependsOn.length === 0,
      );
      if (firstEntryIdx < 0) {
        throw makeError(
          "conflict",
          "协作流水线至少需要一个无前置依赖的首阶段。",
        );
      }

      if (sourceTask) {
        normalizedSpecs[firstEntryIdx] = {
          ...normalizedSpecs[firstEntryIdx],
          provider: sourceTask.provider,
          model: sourceTask.model ?? null,
          effort: sourceTask.effort ?? null,
          useWorktree: Boolean(sourceTask.worktree),
        };
      }

      normalizedSpecs.forEach((spec, idx) => {
        if (sourceTask && idx === firstEntryIdx) return;
        validateMockWorkflowProvider(
          spec.provider,
          isScratch,
          ws.sshHostId ?? null,
        );
      });

      const now = Date.now();
      const templateId = input.templateId?.trim() || null;
      const templateName = input.templateName?.trim() || null;
      const title =
        input.title?.trim() ||
        goal.split(/\r?\n/)[0]?.trim().slice(0, 48) ||
        templateName ||
        "跨 Agent 协作";

      const stages: WorkflowStageState[] = normalizedSpecs.map((spec) => ({
        spec,
        status: "pending",
        taskId: null,
        startedAt: null,
        completedAt: null,
        summaryExcerpt: null,
        error: null,
        runCount: 0,
        checkPassed: null,
        checkSummary: null,
      }));

      stages.forEach((stage, idx) => {
        if (stage.spec.dependsOn.length > 0) return;
        if (sourceTask && idx === firstEntryIdx) {
          stage.taskId = sourceTask.id;
          stage.status = "completed";
          stage.startedAt = sourceTask.createdAt;
          stage.completedAt = sourceTask.updatedAt;
          stage.runCount = 1;
          stage.summaryExcerpt =
            extractMockLatestReply(sourceTask.id) ??
            sourceTask.lastActivity ??
            null;
          return;
        }
        const promptText = [
          `# 跨 Agent 协作阶段：${stage.spec.title}`,
          `- 协作任务：${title}`,
          "",
          "## 协作目标",
          goal,
          stage.spec.promptTemplate
            ? `\n## 本阶段职责\n${stage.spec.promptTemplate}`
            : "",
        ]
          .filter(Boolean)
          .join("\n");
        const isReadOnly = stage.spec.readOnly === true;
        const effectivePolicy = isReadOnly
          ? "ask"
          : (input.approvalPolicy ?? "ask");
        const useWorktree =
          !isReadOnly &&
          stage.spec.useWorktree === true &&
          !isScratch &&
          ws.isGit;
        const task = createMockWorkflowTask(
          ws,
          title,
          stage.spec,
          effectivePolicy,
          useWorktree,
          promptText,
          buildMockWorkflowStageReply(stage.spec, goal, 1),
        );
        stage.taskId = task.id;
        stage.status = "completed";
        stage.startedAt = now;
        stage.completedAt = task.updatedAt;
        stage.runCount = 1;
        stage.summaryExcerpt = extractMockLatestReply(task.id);
      });

      const run: WorkflowRun = {
        id: ulid(),
        template: input.template,
        templateId,
        templateName,
        title,
        workspaceId: ws.id,
        goal,
        status: computeMockWorkflowStatus(stages),
        stages,
        createdAt: now,
        updatedAt: now,
      };
      workflows.set(run.id, run);
      return structuredClone(run);
    },
    workflowAdvance: async (
      input: AdvanceWorkflowStageInput,
    ): Promise<WorkflowRun> => {
      const run = workflows.get(input.workflowId);
      if (!run) {
        throw makeError(
          "not_found",
          `协作流水线 '${input.workflowId}' 不存在。`,
        );
      }
      syncMockWorkflowRun(run);
      const targetIdx = run.stages.findIndex(
        (stage) => stage.spec.id === input.stageId,
      );
      if (targetIdx < 0) {
        throw makeError("not_found", `阶段 '${input.stageId}' 不存在。`);
      }
      const target = run.stages[targetIdx];
      if (
        target.status === "running" ||
        (target.taskId && isMockTaskActive(tasks.get(target.taskId)))
      ) {
        throw makeError(
          "conflict",
          `阶段「${target.spec.title}」正在运行中，请等待本轮完成后再触发。`,
        );
      }

      const upstreamStages =
        target.spec.dependsOn.length > 0
          ? target.spec.dependsOn
              .map((depId) => run.stages.find((s) => s.spec.id === depId))
              .filter((s): s is WorkflowStageState => Boolean(s))
          : run.template === "devContinuousReview"
            ? run.stages.filter(
                (s, idx) =>
                  idx !== targetIdx && Boolean(s.taskId) && s.runCount > 0,
              )
            : [];

      for (const up of upstreamStages) {
        if (!up.taskId || up.status === "pending") {
          throw makeError(
            "conflict",
            `前置阶段「${up.spec.title}」尚未执行，请先完成前置阶段。`,
          );
        }
        if (up.status === "running" || isMockTaskActive(tasks.get(up.taskId))) {
          throw makeError(
            "conflict",
            `前置阶段「${up.spec.title}」仍在运行中，请等待其完成后再推进。`,
          );
        }
        if (up.status === "failed") {
          throw makeError(
            "conflict",
            `前置阶段「${up.spec.title}」执行失败或已取消，请先处理后再推进。`,
          );
        }
      }

      const isScratch = isScratchWorkspaceId(run.workspaceId);
      const ws = isScratch
        ? scratchWorkspace
        : requireWorkspace(run.workspaceId);
      validateMockWorkflowProvider(
        target.spec.provider,
        isScratch,
        ws.sshHostId ?? null,
      );

      const nextRunNumber = target.runCount + 1;
      const upstreamBlocks = upstreamStages.map((up) => {
        const upTask = up.taskId ? tasks.get(up.taskId) : undefined;
        const reply =
          (up.taskId ? extractMockLatestReply(up.taskId) : null) ??
          up.summaryExcerpt ??
          "（无摘录）";
        const diff = up.taskId ? diffsByTask.get(up.taskId) : undefined;
        const wtNote = upTask?.worktree
          ? `\n- 独立 Worktree 分支：\`${upTask.worktree.branch}\``
          : "";
        const checkNote =
          up.checkPassed !== null && up.checkPassed !== undefined
            ? `\n\n#### 上游阶段自动验收结果（braid.json scripts.check）\n- 验收状态：${up.checkPassed ? "通过" : "未通过"}${up.checkSummary ? `\n\`\`\`text\n${up.checkSummary}\n\`\`\`` : ""}`
            : "";
        const filesNote =
          diff && diff.summaries.length > 0
            ? `\n改动文件：${diff.summaries.map((f) => f.path).join(", ")}`
            : "";
        return `### ${up.spec.title}（${up.spec.provider}）${wtNote}\n${reply}${checkNote}${filesNote}`;
      });
      const note = input.customPrompt?.trim() || "";
      const promptText = [
        `# 跨 Agent 协作阶段：${target.spec.title}${nextRunNumber > 1 ? `（第 ${nextRunNumber} 轮）` : ""}`,
        `## 协作目标\n${run.goal}`,
        target.spec.promptTemplate
          ? `## 本阶段职责\n${target.spec.promptTemplate}`
          : "",
        upstreamBlocks.length > 0
          ? `## 上游阶段结论与上下文\n${upstreamBlocks.join("\n\n")}`
          : "",
        note ? `## 用户补充说明\n${note}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      const replyText = buildMockWorkflowStageReply(
        target.spec,
        run.goal,
        nextRunNumber,
        note,
      );
      const now = Date.now();
      const existingTask = target.taskId ? tasks.get(target.taskId) : undefined;
      let task: Task;
      if (existingTask) {
        appendMockWorkflowTurn(existingTask, promptText, replyText);
        task = existingTask;
      } else {
        const isReadOnly = target.spec.readOnly === true;
        const useWorktree =
          !isReadOnly &&
          target.spec.useWorktree === true &&
          !isScratch &&
          ws.isGit;
        task = createMockWorkflowTask(
          ws,
          run.title,
          target.spec,
          "ask",
          useWorktree,
          promptText,
          replyText,
        );
      }

      target.taskId = task.id;
      target.startedAt = now;
      target.completedAt = task.updatedAt;
      target.status = "completed";
      target.error = null;
      target.checkPassed = null;
      target.checkSummary = null;
      target.runCount = nextRunNumber;
      target.summaryExcerpt = extractMockLatestReply(task.id);
      run.updatedAt = now;
      run.status = computeMockWorkflowStatus(run.stages);
      return structuredClone(run);
    },
    workflowDelete: async (workflowId: string): Promise<void> => {
      if (!workflows.delete(workflowId)) {
        throw makeError("not_found", `协作流水线 '${workflowId}' 不存在。`);
      }
    },
    workflowTemplateList: async (): Promise<CustomWorkflowTemplate[]> => {
      const list = [...customWorkflowTemplates.values()].map((item) =>
        structuredClone(item),
      );
      list.sort(
        (a, b) =>
          b.updatedAt - a.updatedAt ||
          b.createdAt - a.createdAt ||
          b.id.localeCompare(a.id),
      );
      return list;
    },
    workflowTemplateSave: async (
      input: SaveCustomWorkflowTemplateInput,
    ): Promise<CustomWorkflowTemplate> => {
      const name = input.name.trim();
      if (!name) {
        throw makeError("conflict", "协作模板名称不能为空。");
      }
      if ([...name].length > 80) {
        throw makeError("conflict", "协作模板名称长度不能超过 80 个字符。");
      }
      if (!input.stages.length) {
        throw makeError("conflict", "自定义协作模板至少需要包含一个阶段。");
      }
      if (input.stages.length > 12) {
        throw makeError("conflict", "自定义协作模板最多支持 12 个阶段。");
      }

      const seenIds = new Set<string>();
      const normalizedStages: CustomWorkflowStageTemplate[] = input.stages.map(
        (stage, idx) => {
          const raw = stage as Partial<CustomWorkflowStageTemplate>;
          const id = typeof raw.id === "string" ? raw.id.trim() : "";
          if (!id) {
            throw makeError(
              "conflict",
              `第 ${idx + 1} 个阶段缺少有效的阶段 ID。`,
            );
          }
          if (seenIds.has(id)) {
            throw makeError("conflict", `存在重复的阶段 ID '${id}'。`);
          }
          seenIds.add(id);
          const title = typeof raw.title === "string" ? raw.title.trim() : "";
          if (!title) {
            throw makeError("conflict", `第 ${idx + 1} 个阶段标题不能为空。`);
          }
          const readOnly = Boolean(raw.readOnly);
          const rawDeps = Array.isArray(raw.dependsOn) ? raw.dependsOn : [];
          return {
            id,
            role:
              typeof raw.role === "string" && raw.role.trim()
                ? raw.role.trim()
                : "custom",
            title,
            readOnly,
            defaultProvider:
              typeof raw.defaultProvider === "string" &&
              raw.defaultProvider.trim()
                ? raw.defaultProvider.trim()
                : null,
            defaultModel:
              typeof raw.defaultModel === "string" && raw.defaultModel.trim()
                ? raw.defaultModel.trim()
                : null,
            defaultEffort: raw.defaultEffort ?? null,
            dependsOn: [
              ...new Set(
                rawDeps
                  .filter((d): d is string => typeof d === "string")
                  .map((d) => d.trim())
                  .filter(Boolean),
              ),
            ],
            parallelGroup:
              typeof raw.parallelGroup === "string" && raw.parallelGroup.trim()
                ? raw.parallelGroup.trim()
                : null,
            promptTemplate:
              typeof raw.promptTemplate === "string"
                ? raw.promptTemplate.trim()
                : "",
            useWorktree: readOnly ? false : (raw.useWorktree ?? null),
          };
        },
      );

      for (const stage of normalizedStages) {
        for (const dep of stage.dependsOn) {
          if (dep === stage.id) {
            throw makeError("conflict", `阶段 '${stage.id}' 不能依赖自身。`);
          }
          if (!seenIds.has(dep)) {
            throw makeError(
              "conflict",
              `阶段 '${stage.id}' 引用了不存在的前置阶段 '${dep}'。`,
            );
          }
        }
      }
      if (!normalizedStages.some((stage) => stage.dependsOn.length === 0)) {
        throw makeError(
          "conflict",
          "协作流水线至少需要一个无前置依赖的首阶段。",
        );
      }

      // Cycle detection via 3-color DFS.
      const byId = new Map(normalizedStages.map((s) => [s.id, s]));
      const color = new Map<string, number>();
      const visit = (id: string): boolean => {
        const state = color.get(id) ?? 0;
        if (state === 1) return true;
        if (state === 2) return false;
        color.set(id, 1);
        for (const dep of byId.get(id)?.dependsOn ?? []) {
          if (visit(dep)) return true;
        }
        color.set(id, 2);
        return false;
      };
      if (normalizedStages.some((s) => visit(s.id))) {
        throw makeError(
          "conflict",
          "协作阶段依赖存在循环，无法保存或创建流水线。",
        );
      }

      const now = Date.now();
      const requestedId = input.id?.trim() || null;
      const existing = requestedId
        ? customWorkflowTemplates.get(requestedId)
        : undefined;
      if (!existing && customWorkflowTemplates.size >= 50) {
        throw makeError(
          "conflict",
          "最多支持保存 50 个自定义协作模板，请先删除不再使用的模板。",
        );
      }
      const saved: CustomWorkflowTemplate = {
        id: existing?.id ?? ulid(),
        name,
        description: input.description.trim(),
        badge: input.badge?.trim() || null,
        stages: normalizedStages,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      customWorkflowTemplates.set(saved.id, saved);
      return structuredClone(saved);
    },
    workflowTemplateDelete: async (templateId: string): Promise<void> => {
      if (!customWorkflowTemplates.delete(templateId)) {
        throw makeError("not_found", `自定义协作模板 '${templateId}' 不存在。`);
      }
    },
    workflowTemplateExport: async (templateId: string): Promise<string> => {
      const tpl = customWorkflowTemplates.get(templateId);
      if (!tpl) {
        throw makeError("not_found", `自定义协作模板 '${templateId}' 不存在。`);
      }
      const payload: Record<string, unknown> = {
        schemaVersion: 1,
        kind: "braid-workflow-template",
        name: tpl.name,
        description: tpl.description,
        stages: tpl.stages,
      };
      if (tpl.badge) payload.badge = tpl.badge;
      return JSON.stringify(payload, null, 2);
    },
    workflowTemplateImport: async (
      rawJson: string,
    ): Promise<CustomWorkflowTemplate> => {
      if (rawJson.length > 256 * 1024) {
        throw makeError(
          "conflict",
          "导入的协作模板 JSON 体积超过 256 KiB 上限。",
        );
      }
      const cleaned = rawJson.replace(/^\uFEFF/, "").trim();
      if (!cleaned) {
        throw makeError("conflict", "请先粘贴或选择要导入的协作模板 JSON。");
      }
      let parsed: Record<string, unknown>;
      try {
        const value = JSON.parse(cleaned) as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("expected JSON object");
        }
        parsed = value as Record<string, unknown>;
      } catch (error) {
        throw makeError(
          "conflict",
          `无法解析协作模板 JSON（请检查格式与必填字段）：${String(error)}`,
        );
      }
      if (parsed.kind !== "braid-workflow-template") {
        throw makeError(
          "conflict",
          `不支持的模板类型 '${String(parsed.kind ?? "")}'（期望 "braid-workflow-template"）。`,
        );
      }
      if (parsed.schemaVersion !== 1) {
        throw makeError(
          "conflict",
          `不支持的协作模板版本 schemaVersion=${String(parsed.schemaVersion ?? "")}（仅支持 v1）。`,
        );
      }
      if (typeof parsed.name !== "string" || !Array.isArray(parsed.stages)) {
        throw makeError("conflict", "模板 JSON 缺少必填字段 name 或 stages。");
      }
      return mockApi.workflowTemplateSave({
        id: null,
        name: parsed.name,
        description:
          typeof parsed.description === "string" ? parsed.description : "",
        badge: typeof parsed.badge === "string" ? parsed.badge : null,
        stages: parsed.stages as CustomWorkflowStageTemplate[],
      });
    },
    workflowRunStageCheck: async (
      workflowId: string,
      stageId: string,
    ): Promise<WorkflowRun> => {
      const run = workflows.get(workflowId);
      if (!run) {
        throw makeError("not_found", `协作流水线 '${workflowId}' 不存在。`);
      }
      syncMockWorkflowRun(run);
      const stage = run.stages.find((item) => item.spec.id === stageId);
      if (!stage) {
        throw makeError("not_found", `阶段 '${stageId}' 不存在。`);
      }
      if (!stage.taskId || stage.status === "pending") {
        throw makeError(
          "conflict",
          `阶段「${stage.spec.title}」尚未启动，无法运行验收脚本。`,
        );
      }
      const task = tasks.get(stage.taskId);
      if (!task) {
        throw makeError("not_found", `阶段关联任务 '${stage.taskId}' 不存在。`);
      }
      if (stage.status === "running" || isMockTaskActive(task)) {
        throw makeError(
          "conflict",
          `阶段「${stage.spec.title}」仍在运行中，请等待完成后再运行验收。`,
        );
      }
      const isScratch = isScratchWorkspaceId(run.workspaceId);
      const ws = isScratch
        ? scratchWorkspace
        : requireWorkspace(run.workspaceId);
      if (isScratch || ws.sshHostId) {
        throw makeError(
          "conflict",
          "仅本地项目支持运行 braid.json 阶段验收脚本。",
        );
      }
      const cfg = await mockApi.workspaceProjectConfig(task.id);
      if (!cfg?.checkCommand) {
        throw makeError(
          "conflict",
          "项目 braid.json 未配置 scripts.check 验收脚本。",
        );
      }
      const shouldFail = run.goal.includes("FAIL_CHECK");
      stage.checkPassed = !shouldFail;
      stage.checkSummary = shouldFail
        ? `未通过（exit 1，610ms）\n$ ${cfg.checkCommand}\nFAIL tests/auth.spec.ts — expected 200, received 401`
        : `通过（exit 0，420ms）\n$ ${cfg.checkCommand}\n✓ 全部 24 条自动化检查通过（0 errors）`;
      run.updatedAt = Date.now();
      return structuredClone(run);
    },
    agentQualityReport: async (
      query: AgentQualityQuery,
    ): Promise<AgentQualityReport> =>
      computeMockAgentQualityReport(
        query,
        [...usageCycles.values()],
        [...usageSubscriptions.values()],
        (provider) => isProviderEffectivelyEnabled(provider),
      ),
    skinList: async (): Promise<SkinSummary[]> => {
      const builtins = getBuiltinSkinDetails().map((d) => d.summary);
      const custom = [...installedSkins.values()].map((item) =>
        structuredClone(item.detail.summary),
      );
      return [...builtins, ...custom];
    },
    skinGet: async (skinId: string): Promise<SkinDetail> => {
      const builtin = getBuiltinSkinDetail(skinId);
      if (builtin) return builtin;
      const found = installedSkins.get(skinId);
      if (!found) {
        throw makeError("not_found", `Skin '${skinId}' is not installed.`);
      }
      return structuredClone(found.detail);
    },
    skinSettingsGet: async (): Promise<SkinSettings> =>
      structuredClone(skinSettings),
    skinSettingsSet: async (next: SkinSettings): Promise<SkinSettings> => {
      const id = validateMockSkinId(next.activeSkinId.trim());
      if (!isBuiltinSkinId(id) && !installedSkins.has(id)) {
        throw makeError("not_found", `Skin '${id}' is not installed.`);
      }
      skinSettings = {
        activeSkinId: id,
        allowCustomCss: Boolean(next.allowCustomCss),
        registryUrls: Array.isArray(next.registryUrls) ? next.registryUrls : [],
        safeMode: Boolean(skinSettings.safeMode),
      };
      return structuredClone(skinSettings);
    },
    skinInstallFromPath: async (path: string): Promise<SkinSummary> => {
      const trimmed = path.trim();
      if (!trimmed) {
        throw makeError("invalid_path", "Skin source path must not be empty.");
      }
      const slug =
        trimmed
          .replace(/^.*[/\\]/, "")
          .replace(/\.(braid-skin|braid-theme\.json|zip|json)$/i, "")
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^[-_]+|[-_]+$/g, "") || "imported-skin";
      const safeId = isBuiltinSkinId(slug) ? `${slug}-custom` : slug;
      const detail = normalizeMockSkinManifest(
        {
          schemaVersion: 1,
          id: safeId,
          name: `Imported (${safeId})`,
          author: "Local Import",
          version: "1.0.0",
          description: `Installed from ${trimmed}`,
          tags: ["imported"],
          previewSwatches: ["#141824", "#1d2335", "#e8eefc", "#38bdf8"],
          variants: {
            dark: {
              "--bg-app": "#141824",
              "--bg-panel": "#1d2335",
              "--text-primary": "#e8eefc",
              "--accent": "#38bdf8",
              "--text-on-accent": "#0e1320",
            },
          },
          codeTheme: { dark: "tokyo-night" },
          background: null,
          fonts: [],
          icons: {},
          iconStrokeWidth: null,
          customCssPath: null,
        },
        new Set(),
        null,
      );
      installedSkins.set(safeId, { detail, assets: new Map() });
      return structuredClone(detail.summary);
    },
    skinInstallFromJson: async (json: string): Promise<SkinSummary> => {
      let parsed: SkinManifest;
      try {
        parsed = JSON.parse(json) as SkinManifest;
      } catch (err) {
        throw makeError("invalid_path", `Invalid skin JSON: ${String(err)}`);
      }
      const detail = normalizeMockSkinManifest(parsed, new Set(), null);
      installedSkins.set(detail.summary.id, { detail, assets: new Map() });
      return structuredClone(detail.summary);
    },
    skinSaveCustom: async (
      input: SaveCustomSkinInput,
    ): Promise<SkinSummary> => {
      const id = validateMockSkinId(input.manifest.id);
      const existing = installedSkins.get(id);
      const assetMap = new Map<string, SkinAssetData>();
      if (input.preserveExistingAssets && existing) {
        for (const [k, v] of existing.assets.entries()) {
          assetMap.set(k, structuredClone(v));
        }
      }
      for (const asset of input.assets ?? []) {
        const rel = normalizeSafeAssetPath(asset.relativePath);
        if (!rel) {
          throw makeError(
            "invalid_path",
            `Unsafe asset path '${asset.relativePath}'.`,
          );
        }
        assetMap.set(rel, {
          relativePath: rel,
          mimeType: mimeFromMockAssetPath(rel),
          dataBase64: asset.dataBase64,
          size: Math.floor((asset.dataBase64.length * 3) / 4),
        });
      }
      const css =
        input.customCss != null
          ? input.customCss.trim()
            ? input.customCss
            : null
          : input.preserveExistingAssets && input.manifest.customCssPath
            ? (existing?.detail.customCss ?? null)
            : null;
      const effectsCss =
        input.effectsCss != null
          ? input.effectsCss.trim()
            ? input.effectsCss
            : null
          : input.preserveExistingAssets && input.manifest.effectsCssPath
            ? (existing?.detail.effectsCss ?? null)
            : null;
      const sceneHtml =
        input.sceneHtml != null
          ? input.sceneHtml.trim()
            ? input.sceneHtml
            : null
          : input.preserveExistingAssets &&
              input.manifest.background?.sceneSandbox
            ? (existing?.detail.sceneHtml ?? null)
            : null;
      const detail = normalizeMockSkinManifest(
        input.manifest,
        new Set(assetMap.keys()),
        css,
        effectsCss,
        sceneHtml,
      );
      installedSkins.set(id, { detail, assets: assetMap });
      return structuredClone(detail.summary);
    },
    skinExport: async (skinId: string, destPath: string): Promise<string> => {
      if (!isBuiltinSkinId(skinId) && !installedSkins.has(skinId)) {
        throw makeError("not_found", `Skin '${skinId}' is not installed.`);
      }
      const trimmed = destPath.trim();
      if (!trimmed) {
        throw makeError(
          "invalid_path",
          "Export destination must not be empty.",
        );
      }
      return trimmed.endsWith(".braid-skin")
        ? trimmed
        : `${trimmed.replace(/[/\\]+$/, "")}/${skinId}.braid-skin`;
    },
    skinDelete: async (skinId: string): Promise<void> => {
      if (isBuiltinSkinId(skinId)) {
        throw makeError(
          "conflict",
          `Built-in skin '${skinId}' cannot be deleted.`,
        );
      }
      if (!installedSkins.delete(skinId)) {
        throw makeError("not_found", `Skin '${skinId}' is not installed.`);
      }
      if (skinSettings.activeSkinId === skinId) {
        skinSettings = { ...skinSettings, activeSkinId: "default" };
      }
    },
    skinReadAsset: async (
      skinId: string,
      relativePath: string,
    ): Promise<SkinAssetData> => {
      const rel = normalizeSafeAssetPath(relativePath);
      if (!rel) {
        throw makeError(
          "invalid_path",
          `Unsafe skin asset path '${relativePath}'.`,
        );
      }
      const found = installedSkins.get(skinId);
      const asset = found?.assets.get(rel);
      if (!asset) {
        throw makeError(
          "not_found",
          `Asset '${rel}' not found in skin '${skinId}'.`,
        );
      }
      return structuredClone(asset);
    },
    skinOpenDir: async (): Promise<void> => undefined,
    skinRegistryListSources: async (): Promise<SkinRegistrySource[]> =>
      structuredClone(skinRegistrySources),
    skinRegistrySaveSources: async (
      sources: SkinRegistrySource[],
    ): Promise<SkinRegistrySource[]> => {
      if (sources.length > 16) {
        throw makeError(
          "conflict",
          "At most 16 skin registry sources are permitted.",
        );
      }
      const existingOfficial = skinRegistrySources.find(
        (s) => s.id === OFFICIAL_REGISTRY_ID,
      );
      const passedOfficial = sources.find((s) => s.id === OFFICIAL_REGISTRY_ID);
      const official: SkinRegistrySource = {
        id: OFFICIAL_REGISTRY_ID,
        name: "Braid Official Community Registry",
        url: OFFICIAL_REGISTRY_URL,
        enabled: passedOfficial?.enabled ?? existingOfficial?.enabled ?? true,
        builtin: true,
      };
      const seenIds = new Set<string>([OFFICIAL_REGISTRY_ID]);
      const seenUrls = new Set<string>([OFFICIAL_REGISTRY_URL]);
      const normalized: SkinRegistrySource[] = [official];
      for (const raw of sources) {
        if (raw.id === OFFICIAL_REGISTRY_ID) continue;
        const id = validateMockSkinId(raw.id.trim());
        const name = raw.name.trim();
        if (!name) {
          throw makeError(
            "invalid_path",
            "Registry source name must not be empty.",
          );
        }
        const url = validateMockRegistryUrl(raw.url);
        if (seenIds.has(id) || seenUrls.has(url)) {
          throw makeError(
            "conflict",
            `Duplicate registry source ID or URL: '${id}'.`,
          );
        }
        seenIds.add(id);
        seenUrls.add(url);
        normalized.push({
          id,
          name,
          url,
          enabled: Boolean(raw.enabled),
          builtin: false,
        });
      }
      skinRegistrySources = normalized;
      skinSettings = {
        ...skinSettings,
        registryUrls: normalized.filter((s) => !s.builtin).map((s) => s.url),
      };
      return structuredClone(skinRegistrySources);
    },
    skinRegistryFetch: async (
      sourceId?: string | null,
    ): Promise<SkinRegistryCatalog> => {
      const targetSources = sourceId
        ? skinRegistrySources.filter((s) => s.id === sourceId)
        : skinRegistrySources.filter((s) => s.enabled);
      if (sourceId && targetSources.length === 0) {
        throw makeError(
          "not_found",
          `Skin registry source '${sourceId}' not found.`,
        );
      }
      const entries: RemoteSkinEntry[] = [];
      const errors: SkinRegistrySourceError[] = [];
      for (const source of targetSources) {
        for (const blueprint of mockBlueprintsForSource(source)) {
          const installed = installedSkins.get(blueprint.entry.id);
          const installedVersion = installed?.detail.summary.version ?? null;
          entries.push({
            ...blueprint.entry,
            registryId: source.id,
            installedVersion,
            updateAvailable: Boolean(
              installedVersion &&
                compareMockSemver(installedVersion, blueprint.entry.version),
            ),
          });
        }
      }
      return {
        fetchedAt: Date.now(),
        sources: structuredClone(skinRegistrySources),
        entries,
        errors,
      };
    },
    skinRegistryInstall: async (
      registryId: string,
      skinId: string,
    ): Promise<SkinSummary> => {
      const source = skinRegistrySources.find((s) => s.id === registryId);
      if (!source) {
        throw makeError(
          "not_found",
          `Skin registry source '${registryId}' not found.`,
        );
      }
      const blueprint = mockBlueprintsForSource(source).find(
        (item) => item.entry.id === skinId,
      );
      if (!blueprint) {
        throw makeError(
          "not_found",
          `Skin '${skinId}' not found in registry '${registryId}'.`,
        );
      }
      const assetMap = new Map<string, SkinAssetData>();
      for (const asset of blueprint.assets ?? []) {
        assetMap.set(asset.relativePath, structuredClone(asset));
      }
      const detail = normalizeMockSkinManifest(
        structuredClone(blueprint.manifest),
        new Set(assetMap.keys()),
        blueprint.customCss ?? null,
        blueprint.effectsCss ?? null,
        blueprint.sceneHtml ?? null,
      );
      installedSkins.set(detail.summary.id, { detail, assets: assetMap });
      return structuredClone(detail.summary);
    },
    ...botsModule.api,
    advanceAsyncTransitions: botsModule.advanceAsyncTransitions,
    pendingAsyncTransitionCount: botsModule.pendingAsyncTransitionCount,
    resetBots: botsModule.reset,
  };

  function isMockTaskActive(task: Task | undefined): boolean {
    if (!task) return false;
    return (
      task.status === "starting" ||
      task.status === "running" ||
      task.status === "awaitingApproval"
    );
  }

  function validateMockWorkflowProvider(
    providerId: string,
    isScratch: boolean,
    workspaceHostId: string | null,
  ) {
    if (!providerId) {
      throw makeError("conflict", "每个阶段都必须指定一个可用的 Agent。");
    }
    const remote = parseRemoteProviderId(providerId);
    if (!isScratch && (remote?.hostId ?? null) !== workspaceHostId) {
      throw makeError("conflict", "请选择与工作区位于同一主机的可用 Agent。");
    }
    if (!isProviderEffectivelyEnabled(providerId)) {
      throw makeError("conflict", `Agent '${providerId}' 已停用。`);
    }
    const info = remote
      ? (() => {
          const host = sshHosts.get(remote.hostId);
          if (!host?.enabled) return undefined;
          return remote.isCustomAcp
            ? providers.get(providerId)
            : (buildRemoteProviderInfo(host, remote.kind) ?? undefined);
        })()
      : (seedProviders.get(providerId) ?? providers.get(providerId));
    if (info?.status !== "ready") {
      throw makeError(
        "provider_unavailable",
        `Agent '${providerId}' 当前不可用。`,
      );
    }
  }

  function computeMockWorkflowStatus(
    stages: WorkflowStageState[],
  ): WorkflowRunStatus {
    if (stages.some((s) => s.status === "running")) return "active";
    if (stages.length > 0 && stages.every((s) => s.status === "completed")) {
      return "completed";
    }
    if (stages.some((s) => s.status === "failed")) return "failed";
    return "active";
  }

  function extractMockLatestReply(taskId: string): string | null {
    const history = eventsByTask.get(taskId) ?? [];
    const pending = new Map<string, string>();
    let latest: string | null = null;
    for (const env of history) {
      if (env.event.type === "messageDelta") {
        pending.set(
          env.event.itemId,
          (pending.get(env.event.itemId) ?? "") + env.event.text,
        );
      } else if (env.event.type === "messageDone") {
        const text = pending.get(env.event.itemId)?.trim();
        if (text) latest = text;
        pending.delete(env.event.itemId);
      }
    }
    if (!latest) return null;
    return latest.length > 600 ? `${latest.slice(0, 600)}...` : latest;
  }

  function syncMockWorkflowRun(run: WorkflowRun) {
    for (const stage of run.stages) {
      if (!stage.taskId) continue;
      const task = tasks.get(stage.taskId);
      if (!task) {
        if (stage.status === "running") {
          stage.status = "failed";
          stage.error = "关联任务已被删除。";
        }
        continue;
      }
      const nextStatus: WorkflowStageStatus = isMockTaskActive(task)
        ? "running"
        : task.status === "failed" || task.status === "cancelled"
          ? "failed"
          : "completed";
      stage.status = nextStatus;
      if (nextStatus === "completed" || nextStatus === "failed") {
        stage.completedAt = task.updatedAt;
      } else {
        stage.completedAt = null;
      }
      const excerpt = extractMockLatestReply(task.id);
      if (excerpt) stage.summaryExcerpt = excerpt;
    }
    run.status = computeMockWorkflowStatus(run.stages);
  }

  function buildMockWorkflowStageReply(
    spec: WorkflowStageSpec,
    goal: string,
    runNumber: number,
    customNote?: string,
  ): string {
    const noteSuffix = customNote ? ` 已结合补充要求「${customNote}」。` : "";
    switch (spec.role) {
      case "reviewer":
      case "continuous_reviewer":
        return `第 ${runNumber} 轮只读审阅完成（目标：${goal.slice(0, 48)}）：\n1. [重要] 建议补充边界条件与空值校验单测。\n2. [建议] 梳理错误处理路径并确认日志脱敏。${noteSuffix}`;
      case "fixer":
        return `已依据上游审阅意见完成修复并补充单元测试，验证通过。${noteSuffix}`;
      case "planner":
        return `已完成技术方案规划（目标：${goal.slice(0, 48)}）：拆分接口定义、核心逻辑与回归单测三步落地。${noteSuffix}`;
      case "tester":
        return `已完成独立测试与边界验证：核心用例与回归检查全部通过。${noteSuffix}`;
      case "analyst_a":
        return `独立分析 A 结论：推荐从架构简洁度与可维护性优先落地，关注状态一致性。${noteSuffix}`;
      case "analyst_b":
        return `独立分析 B 结论：建议优先保障安全隔离与失败回滚路径，并预留扩展点。${noteSuffix}`;
      case "synthesizer":
        return `综合汇总结论：结合分析 A 与分析 B 的共识，建议先落地核心闭环并辅以严格安全守卫。${noteSuffix}`;
      default:
        return `第 ${runNumber} 轮阶段「${spec.title}」已完成（目标：${goal.slice(0, 48)}），核心改动已就绪等待审阅。${noteSuffix}`;
    }
  }

  function appendMockWorkflowTurn(
    task: Task,
    promptText: string,
    replyText: string,
  ) {
    const turnId = ulid();
    const itemId = `wf-msg-${ulid().slice(-6)}`;
    emitTaskEvent(task, turnId, {
      type: "turnStarted",
      turnId,
      content: [{ text: { text: promptText } }],
    });
    emitTaskEvent(task, turnId, {
      type: "messageDelta",
      itemId,
      text: replyText,
    });
    emitTaskEvent(task, turnId, {
      type: "messageDone",
      itemId,
    });
    emitTaskEvent(task, turnId, {
      type: "turnCompleted",
      turnId,
      stopReason: "endTurn",
      usage: null,
      durationMs: 360,
    });
    task.status = "idle";
    emitTaskUpdated(task);
  }

  function createMockWorkflowTask(
    ws: Workspace,
    workflowTitle: string,
    spec: WorkflowStageSpec,
    approvalPolicy: CreateTaskInput["approvalPolicy"],
    useWorktree: boolean,
    promptText: string,
    replyText: string,
  ): Task {
    const now = Date.now();
    const taskId = ulid();
    const slug = taskId.slice(-8).toLowerCase();
    const currentWsBranch = workspaceBranches.get(ws.id)?.current ?? "main";
    const worktree =
      useWorktree && !isScratchWorkspaceId(ws.id) && ws.isGit
        ? {
            path: ws.sshHostId
              ? `/home/dev/.local/share/braid/worktrees/${ws.name}-${slug}/wf-${spec.id}-${slug}`
              : `C:\\Users\\demo\\AppData\\Local\\Braid\\worktrees\\${ws.name}-${slug}\\wf-${spec.id}-${slug}`,
            branch: `braid/wf-${spec.id}-${slug}`,
            baseBranch: currentWsBranch,
            baseCommit: "a1b2c3d4",
          }
        : null;
    const models =
      seed.modelsByProvider[providerKind(spec.provider)] ??
      seed.modelsByProvider.mock;
    const task: Task = {
      id: taskId,
      workspaceId: ws.id,
      title: `${spec.title} · ${workflowTitle}`,
      provider: spec.provider,
      model:
        spec.model ??
        models.find((m) => m.isDefault)?.id ??
        models[0]?.id ??
        null,
      mode: null,
      effort: spec.effort ?? null,
      approvalPolicy,
      status: "idle",
      unread: false,
      cwd: worktree?.path ?? ws.path,
      worktree,
      providerSessionId: `mock-wf-${taskId.slice(-6)}`,
      diffStats: { files: 0, additions: 0, deletions: 0 },
      pinned: false,
      archived: false,
      createdAt: now,
      updatedAt: now,
      lastEventSeq: 0,
    };
    tasks.set(taskId, task);
    eventsByTask.set(taskId, []);
    emitSessionStartup(task);
    appendMockWorkflowTurn(task, promptText, replyText);
    return task;
  }

  function detachMockTaskForCli(taskId: TaskId): TaskCliResumeInfo {
    const task = requireTask(taskId);
    if (
      task.status === "starting" ||
      task.status === "running" ||
      task.status === "awaitingApproval"
    ) {
      throw makeError(
        "conflict",
        "任务正在运行或等待审批，请先停止当前轮次后再切回原生 CLI。",
      );
    }
    const info = buildMockCliResumeInfo(task);
    if (!info.supported) {
      throw makeError(
        "conflict",
        info.unsupportedReason ?? "当前任务不支持在原生 CLI 中继续。",
      );
    }
    if (task.status === "idle") {
      task.status = "disconnected";
      task.updatedAt = Date.now();
      emitTaskUpdated(task);
    }
    return info;
  }

  function quoteMockPosixArg(arg: string): string {
    if (/^[A-Za-z0-9._/-]+$/.test(arg)) return arg;
    return `'${arg.replace(/'/g, "'\\''")}'`;
  }

  function buildMockCliResumeInfo(task: Task): TaskCliResumeInfo {
    const workspace = workspaces.get(task.workspaceId);
    const remote = parseRemoteProviderId(task.provider);
    const isRemote =
      Boolean(workspace?.sshHostId) ||
      remote !== null ||
      task.provider.startsWith("ssh:");
    const cwd = task.cwd.trim() || workspace?.path || "";
    const rawSid = task.providerSessionId?.trim() || null;

    const unsupported = (
      reason: string,
      sessionId: string | null = rawSid,
    ): TaskCliResumeInfo => ({
      supported: false,
      providerSessionId: sessionId,
      commandLine: null,
      argv: [],
      cwd,
      isRemote,
      canSyncBack: false,
      unsupportedReason: reason,
    });

    if (task.archived) {
      return unsupported("已归档任务无法在原生 CLI 中继续，请先取消归档。");
    }
    if (!rawSid) {
      return unsupported(
        "该会话尚未分配原生会话 ID，请先发送至少一条消息。",
        null,
      );
    }

    const baseKind = remote ? remote.kind : task.provider;
    if (
      baseKind === "mock" ||
      baseKind.startsWith("acp:") ||
      remote?.isCustomAcp ||
      !["codex", "claude", "opencode", "pi", "kimi", "agy"].includes(baseKind)
    ) {
      return unsupported(
        `当前 Agent（${task.provider}）暂不支持原生 CLI 接续。`,
      );
    }

    let effectiveSid = rawSid;
    let cliArgs: string[];
    if (baseKind === "codex") {
      cliArgs = ["resume", rawSid];
    } else if (baseKind === "claude" || baseKind === "kimi") {
      cliArgs = ["--resume", rawSid];
    } else if (baseKind === "opencode" || baseKind === "pi") {
      cliArgs = ["--session", rawSid];
    } else if (rawSid.startsWith("desktop:")) {
      const stripped = rawSid.slice("desktop:".length);
      if (isRemote) {
        return unsupported(
          "Antigravity 桌面版会话仅支持在本机原生 CLI 中恢复。",
          stripped || null,
        );
      }
      if (!stripped.trim()) {
        return unsupported("Antigravity 桌面版会话 ID 为空，无法恢复。", null);
      }
      effectiveSid = stripped;
      cliArgs = ["--app-data-dir", "antigravity", "--resume", stripped];
    } else {
      cliArgs = ["--resume", rawSid];
    }

    const customExe = providerConfigs.get(task.provider)?.executable?.trim();
    if (remote) {
      const host = sshHosts.get(remote.hostId);
      if (!host) {
        return unsupported(
          `找不到对应的 SSH 远端主机配置「${remote.hostId}」。`,
          effectiveSid,
        );
      }
      if (!host.enabled) {
        return unsupported(
          `SSH 远端主机「${host.name}」已停用。`,
          effectiveSid,
        );
      }
      const hostCmdMap: Record<string, string | null | undefined> = {
        agy: host.agyCommand,
        codex: host.codexCommand,
        claude: host.claudeCommand,
        opencode: host.opencodeCommand,
        pi: host.piCommand,
      };
      const remoteProg = customExe || hostCmdMap[baseKind]?.trim() || baseKind;
      const remoteCmd = [remoteProg, ...cliArgs]
        .map(quoteMockPosixArg)
        .join(" ");
      const remoteScript = `cd -P -- '${cwd.replace(/'/g, "'\\''")}' && ${remoteCmd}`;
      const argv = ["ssh", "-t"];
      if (host.port) argv.push("-p", String(host.port));
      if (host.user?.trim()) argv.push("-l", host.user.trim());
      if (host.identityFile?.trim()) argv.push("-i", host.identityFile.trim());
      argv.push(...host.extraSshArgs, "--", host.host, remoteScript);
      return {
        supported: true,
        providerSessionId: effectiveSid,
        commandLine: argv.map(quoteMockPosixArg).join(" "),
        argv,
        cwd,
        isRemote: true,
        canSyncBack: false,
        unsupportedReason: null,
      };
    }

    const program = customExe || baseKind;
    const argv = [program, ...cliArgs];
    return {
      supported: true,
      providerSessionId: effectiveSid,
      commandLine: argv.map(quoteMockPosixArg).join(" "),
      argv,
      cwd,
      isRemote: false,
      canSyncBack: ["agy", "codex", "claude", "opencode", "kimi"].includes(
        baseKind,
      ),
      unsupportedReason: null,
    };
  }

  const mockPrs = new Map<string, import("@braid/protocol-ts").CreatePrInput>();
  const mockPushed = new Set<string>();

  const voiceStorageKey = "braid:mock:voice-config";
  let voiceConfig: VoiceConfig = defaultMockVoiceConfig();
  if (import.meta.env?.MODE === "mock" && typeof localStorage !== "undefined") {
    try {
      const rawVoice = localStorage.getItem(voiceStorageKey);
      if (rawVoice) {
        voiceConfig = normalizeMockVoiceConfig(JSON.parse(rawVoice));
      }
    } catch {
      // Ignore invalid browser preview state.
    }
  }

  function persistVoiceConfig() {
    if (
      import.meta.env?.MODE !== "mock" ||
      typeof localStorage === "undefined"
    ) {
      return;
    }
    try {
      localStorage.setItem(voiceStorageKey, JSON.stringify(voiceConfig));
    } catch {
      // Ignore storage quota errors in private preview mode.
    }
  }

  const usageCycles = new Map<string, MockUsageCycleRecord>();
  const usageCycleStorageKey = "braid:mock:usage-cycles";

  function persistUsageCycles() {
    if (!persistUsageSubs) return;
    try {
      localStorage.setItem(
        usageCycleStorageKey,
        JSON.stringify([...usageCycles.values()]),
      );
    } catch {
      // Ignore storage errors in private browsing mode.
    }
  }

  const usageSubscriptions = new Map<string, MockUsageSubscription>();
  const usageSubStorageKey = "braid:mock:usage-subscriptions";
  const persistUsageSubs =
    import.meta.env?.MODE === "mock" && typeof localStorage !== "undefined";

  function persistUsageSubscriptions() {
    if (!persistUsageSubs) return;
    try {
      localStorage.setItem(
        usageSubStorageKey,
        JSON.stringify([...usageSubscriptions.values()]),
      );
    } catch {
      // Ignore storage errors in private browsing mode.
    }
  }

  let loadedUsageSubs = false;
  if (persistUsageSubs) {
    try {
      const rawText = localStorage.getItem(usageSubStorageKey);
      if (rawText !== null) {
        const parsed = JSON.parse(rawText);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const norm = normalizeMockUsageSubscription(item);
            usageSubscriptions.set(norm.id, norm);
          }
          loadedUsageSubs = true;
        }
      }
    } catch {
      // Ignore invalid browser preview state.
    }
  }
  if (!loadedUsageSubs) {
    for (const sub of createDefaultMockUsageSubscriptions()) {
      usageSubscriptions.set(sub.id, sub);
    }
  }

  let loadedUsageCycles = false;
  if (persistUsageSubs) {
    try {
      const rawText = localStorage.getItem(usageCycleStorageKey);
      if (rawText !== null) {
        const parsed = JSON.parse(rawText);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const norm = normalizeMockUsageCycle(item, undefined);
            usageCycles.set(norm.id, norm);
          }
          loadedUsageCycles = true;
        }
      }
    } catch {
      // Ignore invalid browser preview state.
    }
  }
  if (!loadedUsageCycles) {
    for (const rec of createDefaultMockUsageCycles(Date.now())) {
      usageCycles.set(rec.id, rec);
    }
  }

  const customAcp = new Map<string, CustomAcpDefinition>();
  const storageKey = "braid:mock:custom-acp-providers";
  const persistDefinitions =
    import.meta.env?.MODE === "mock" && typeof localStorage !== "undefined";

  function putCustomAcp(config: CustomAcpDefinition): ProviderInfo {
    const id = customAcpProviderId(config.id, config.sshHostId);
    const host = config.sshHostId ? sshHosts.get(config.sshHostId) : undefined;
    const ready: ProviderInfo = {
      id,
      displayName: config.displayName,
      executable: config.command,
      status: "ready",
      version: "1.0.0-mock",
      statusDetail: null,
      capabilities: {
        loadSession: true,
        images: true,
        setModel: true,
        setMode: true,
        slashCommands: true,
        plan: true,
        usage: false,
      },
    };
    customAcp.set(config.id, config);
    seedProviders.set(id, ready);
    seed.modelsByProvider[id] = [
      {
        id: "acp-standard",
        displayName: "ACP Standard",
        efforts: [],
        isDefault: true,
      },
    ];
    const effectiveEnabled = config.enabled && (host ? host.enabled : true);
    const info = effectiveEnabled
      ? ready
      : makeDisabledProviderInfo(id, config.displayName);
    providers.set(id, info);
    return info;
  }

  function ensureCustomIdle(id: string, action: string) {
    if (
      [...tasks.values()].some(
        (task) =>
          task.provider === id &&
          ["starting", "running", "awaitingApproval"].includes(task.status),
      )
    ) {
      throw makeError("conflict", `存在运行中的任务，请先停止后再${action}。`);
    }
  }

  function persistCustomAcp() {
    if (!persistDefinitions) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify([...customAcp.values()]));
    } catch {
      // Browser storage may be unavailable in private preview sessions.
    }
  }

  if (persistDefinitions) {
    try {
      const raw = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
      for (const input of Array.isArray(raw) ? raw : []) {
        const config = normalizeCustomAcp(input);
        const id = customAcpProviderId(config.id, config.sshHostId);
        const settings = providerConfigs.get(id) ?? defaultProviderConfig();
        providerConfigs.set(id, {
          ...settings,
          enabled: config.enabled,
          processMode: config.processMode,
        });
        if (!config.sshHostId || sshHosts.has(config.sshHostId)) {
          putCustomAcp(config);
        } else {
          customAcp.set(config.id, config);
        }
      }
    } catch {
      // Ignore invalid browser preview state.
    }
  }

  const setProviderConfig = mockApi.providerConfigSet;
  mockApi.providerConfigSet = async (providerId, input) => {
    const id = providerId.trim();
    const parsedCustom = parseCustomAcpId(id);
    if (!parsedCustom) return setProviderConfig(id, input);
    const config = customAcp.get(parsedCustom.slug);
    if (!config || (config.sshHostId ?? null) !== parsedCustom.hostId) {
      throw makeError("not_found", "自定义 ACP Agent 不存在。");
    }
    const settings = sanitizeProviderConfig({ ...input, executable: null });
    const current = providerConfigs.get(id) ?? defaultProviderConfig();
    if (
      current.processMode !== settings.processMode ||
      JSON.stringify(current.extraArgs) !==
        JSON.stringify(settings.extraArgs) ||
      JSON.stringify(current.env) !== JSON.stringify(settings.env)
    ) {
      ensureCustomIdle(id, "修改启动配置");
    }
    providerConfigs.set(id, settings);
    savePersistedProviderConfigs(providerConfigs);
    const info = putCustomAcp({
      ...config,
      enabled: settings.enabled,
      processMode: settings.processMode,
    });
    persistCustomAcp();
    if (current.enabled !== settings.enabled) emitProviderUpdated(info);
    return structuredClone(settings);
  };

  if (import.meta.env?.MODE === "mock" && typeof window !== "undefined") {
    (window as MockDebugWindow).api = mockApi;
  }

  return mockApi;
}

type CustomAcpDefinition = import("@braid/protocol-ts").CustomAcpProviderConfig;

function customAcpSlug(input: string): string {
  const slug = input.trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(slug)) {
    throw makeError(
      "invalid_path",
      "标识须为 1 到 40 个小写字母、数字、下划线或连字符，并以字母或数字开头。",
    );
  }
  return slug;
}

function normalizeCustomAcp(config: CustomAcpDefinition): CustomAcpDefinition {
  const id = customAcpSlug(config.id);
  const displayName = config.displayName.trim();
  if (!displayName || [...displayName].length > 60) {
    throw makeError("invalid_path", "展示名称须为 1 到 60 个字符。");
  }
  const command = config.command.trim();
  if (!command || /[\r\n\0]/.test(config.command)) {
    throw makeError("invalid_path", "请填写单行可执行命令或路径。");
  }
  const args = (config.args ?? []).filter((arg) => arg.trim());
  const env = config.env ?? [];
  if (
    args.some((arg) => arg.includes("\0")) ||
    env.some(({ key, value }) => /[=\r\n\0]/.test(key) || value.includes("\0"))
  ) {
    throw makeError("invalid_path", "启动参数或环境变量含有非法字符。");
  }
  const sshHostId =
    typeof config.sshHostId === "string" && config.sshHostId.trim().length > 0
      ? config.sshHostId.trim()
      : null;
  if (sshHostId && !/^[A-Za-z0-9_-]{1,64}$/.test(sshHostId)) {
    throw makeError("invalid_path", "SSH 主机标识无效。");
  }
  return {
    id,
    displayName,
    command,
    args,
    env: env
      .map(({ key, value }) => ({ key: key.trim(), value }))
      .filter(({ key }) => key),
    processMode: config.processMode ?? "shared",
    enabled: config.enabled ?? true,
    ...(sshHostId ? { sshHostId } : {}),
  };
}

type MockUsageSubscription = import("@braid/protocol-ts").UsageSubscription;
type MockUsageCycleRecord = import("@braid/protocol-ts").UsageCycleRecord;
type MockUsageCycleEstimateQuery =
  import("@braid/protocol-ts").UsageCycleTokenEstimateQuery;
type MockUsageAnalyticsQuery = import("@braid/protocol-ts").UsageAnalyticsQuery;
type MockUsageAnalyticsReport =
  import("@braid/protocol-ts").UsageAnalyticsReport;
type MockUsageTotals = import("@braid/protocol-ts").UsageTotals;
type MockUsageDailyPoint = import("@braid/protocol-ts").UsageDailyPoint;
type MockSubscriptionUsageSummary =
  import("@braid/protocol-ts").SubscriptionUsageSummary;

interface MockTurnMetric {
  source: "braid" | "external:opencode" | "external:codex" | "external:pi";
  provider: string;
  model: string;
  workspaceId: string;
  workspaceName: string;
  taskKey: string;
  timestampMs: number;
  durationMs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

const MOCK_MS_PER_DAY = 86_400_000;

function createDefaultMockUsageSubscriptions(): MockUsageSubscription[] {
  return [
    {
      id: "sub-agy-ultra",
      name: "Google AI Ultra (Antigravity)",
      providers: ["agy"],
      includeRemote: true,
      modelPatterns: [],
      billingCycle: "monthly",
      cycleAnchorDay: 1,
      currency: "USD",
      tokenQuota: 80_000_000,
      accountLabel: "personal",
      enabled: true,
    },
    {
      id: "sub-codex-pro",
      name: "ChatGPT Pro / Codex",
      providers: ["codex"],
      includeRemote: true,
      modelPatterns: ["gpt-5"],
      billingCycle: "weekly",
      cycleAnchorDay: 3,
      currency: "USD",
      tokenQuota: 50_000_000,
      manualUsedTokens: 2_850_000,
      manualNote: "Web chat + CLI code review",
      manualUpdatedAt: Date.now() - 3 * 3_600_000,
      accountLabel: "chatgpt1",
      cycleShortLabel: "周",
      enabled: true,
    },
    {
      id: "sub-codex-5h",
      name: "ChatGPT Pro / Codex (5h window)",
      providers: ["codex"],
      includeRemote: true,
      modelPatterns: ["gpt-5"],
      billingCycle: "customHours",
      cycleAnchorDay: 1,
      customCycleHours: 5,
      currency: "USD",
      accountLabel: "chatgpt1",
      cycleShortLabel: "5h",
      enabled: true,
    },
    {
      id: "sub-opencode-api",
      name: "OpenCode & Pi Coding Plan",
      providers: ["opencode", "pi"],
      includeRemote: true,
      modelPatterns: [],
      billingCycle: "monthly",
      cycleAnchorDay: 5,
      currency: "CNY",
      turnQuota: 260,
      accountLabel: "team",
      enabled: true,
    },
  ];
}

const MOCK_MS_PER_HOUR = 3_600_000;

function mockCycleRecord(
  input: Partial<MockUsageCycleRecord> &
    Pick<
      MockUsageCycleRecord,
      "id" | "providerLabel" | "cycleLabel" | "periodStartMs" | "periodEndMs"
    >,
  nowMs: number,
): MockUsageCycleRecord {
  return {
    tokensTotal: 0,
    status: "active",
    createdAt: nowMs,
    updatedAt: nowMs,
    ...input,
  };
}

/** Demo seed: four active cycles plus 14 archived cycles (two history pages). */
function createDefaultMockUsageCycles(nowMs: number): MockUsageCycleRecord[] {
  const out: MockUsageCycleRecord[] = [];
  out.push(
    mockCycleRecord(
      {
        id: "cyc-codex-week",
        subscriptionId: "sub-codex-pro",
        providerLabel: "Codex",
        accountLabel: "chatgpt1",
        cycleLabel: "周",
        periodStartMs: nowMs - 3 * MOCK_MS_PER_DAY - 21 * MOCK_MS_PER_HOUR,
        periodEndMs:
          nowMs + 3 * MOCK_MS_PER_DAY + 3 * MOCK_MS_PER_HOUR + 120_000,
        usedPercent: 95,
        tokensTotal: 27_879_525,
        tokensEffective: 7_718_117,
      },
      nowMs,
    ),
    mockCycleRecord(
      {
        id: "cyc-codex-5h",
        subscriptionId: "sub-codex-5h",
        providerLabel: "Codex",
        accountLabel: "chatgpt1",
        cycleLabel: "5h",
        periodStartMs: nowMs - 105 * 60_000,
        periodEndMs: nowMs + 195 * 60_000,
        usedPercent: 22,
        tokensTotal: 4_512_300,
        tokensEffective: 1_204_000,
      },
      nowMs,
    ),
    mockCycleRecord(
      {
        id: "cyc-agy-month",
        subscriptionId: "sub-agy-ultra",
        providerLabel: "Antigravity",
        accountLabel: "personal",
        cycleLabel: "月",
        periodStartMs: nowMs - 19 * MOCK_MS_PER_DAY,
        periodEndMs: nowMs + 11 * MOCK_MS_PER_DAY,
        usedPercent: 81,
        tokensTotal: 61_230_000,
        tokensEffective: 18_940_000,
      },
      nowMs,
    ),
    mockCycleRecord(
      {
        id: "cyc-opencode-month",
        subscriptionId: "sub-opencode-api",
        providerLabel: "OpenCode",
        accountLabel: "team",
        cycleLabel: "月",
        periodStartMs: nowMs - 8 * MOCK_MS_PER_DAY,
        periodEndMs: nowMs + 22 * MOCK_MS_PER_DAY,
        usedPercent: 14,
        tokensTotal: 3_120_450,
      },
      nowMs,
    ),
  );

  // 5h windows: newest first, going back in time. Every 4th ends in an early reset.
  const fiveHourReasons = [
    "naturalRefresh",
    "earlyReset",
    "naturalRefresh",
    "naturalRefresh",
    "earlyReset",
    "naturalRefresh",
    "subscriptionEnded",
    "manual",
  ] as const;
  fiveHourReasons.forEach((status, idx) => {
    const end = nowMs - 105 * 60_000 - idx * 5 * MOCK_MS_PER_HOUR - 1;
    const start = end + 1 - 5 * MOCK_MS_PER_HOUR;
    out.push(
      mockCycleRecord(
        {
          id: `cyc-codex-5h-h${idx + 1}`,
          subscriptionId: "sub-codex-5h",
          providerLabel: "Codex",
          accountLabel: "chatgpt1",
          cycleLabel: "5h",
          periodStartMs: start,
          periodEndMs: end,
          usedPercent: [64, 100, 38, 72, 91, 47, 55, 29][idx],
          tokensTotal: 2_100_000 + idx * 731_000,
          tokensEffective: 640_000 + idx * 190_000,
          status,
          endedAtMs: status === "earlyReset" ? end - 50 * 60_000 : end,
        },
        nowMs,
      ),
    );
  });

  // Weekly windows.
  const weeklyReasons = [
    "naturalRefresh",
    "earlyReset",
    "subscriptionEnded",
  ] as const;
  weeklyReasons.forEach((status, idx) => {
    const end =
      nowMs -
      3 * MOCK_MS_PER_DAY -
      21 * MOCK_MS_PER_HOUR -
      idx * 7 * MOCK_MS_PER_DAY -
      1;
    const start = end + 1 - 7 * MOCK_MS_PER_DAY;
    out.push(
      mockCycleRecord(
        {
          id: `cyc-codex-week-h${idx + 1}`,
          subscriptionId: "sub-codex-pro",
          providerLabel: "Codex",
          accountLabel: "chatgpt1",
          cycleLabel: "周",
          periodStartMs: start,
          periodEndMs: end,
          usedPercent: [88, 100, 61][idx],
          tokensTotal: 21_400_000 + idx * 3_200_000,
          tokensEffective: 6_100_000 + idx * 900_000,
          status,
          endedAtMs: status === "earlyReset" ? end - 2 * MOCK_MS_PER_DAY : end,
        },
        nowMs,
      ),
    );
  });

  // Monthly windows for Antigravity.
  (
    [
      ["naturalRefresh", 74],
      ["naturalRefresh", 93],
    ] as const
  ).forEach(([status, pct], idx) => {
    const end = nowMs - 19 * MOCK_MS_PER_DAY - idx * 30 * MOCK_MS_PER_DAY - 1;
    out.push(
      mockCycleRecord(
        {
          id: `cyc-agy-month-h${idx + 1}`,
          subscriptionId: "sub-agy-ultra",
          providerLabel: "Antigravity",
          accountLabel: "personal",
          cycleLabel: "月",
          periodStartMs: end + 1 - 30 * MOCK_MS_PER_DAY,
          periodEndMs: end,
          usedPercent: pct,
          tokensTotal: 52_800_000 + idx * 4_100_000,
          tokensEffective: 15_300_000 + idx * 1_300_000,
          status,
          endedAtMs: end,
        },
        nowMs,
      ),
    );
  });

  // A manually back-filled record without any subscription link.
  out.push(
    mockCycleRecord(
      {
        id: "cyc-manual-claude",
        providerLabel: "Claude Code",
        accountLabel: "work",
        cycleLabel: "周",
        periodStartMs: nowMs - 40 * MOCK_MS_PER_DAY,
        periodEndMs: nowMs - 33 * MOCK_MS_PER_DAY,
        usedPercent: 67.5,
        tokensTotal: 9_800_000,
        status: "manual",
        endedAtMs: nowMs - 33 * MOCK_MS_PER_DAY,
        note: "Back-filled from billing page",
      },
      nowMs,
    ),
  );
  return out;
}

function normalizeMockUsageCycle(
  input: MockUsageCycleRecord,
  existing: MockUsageCycleRecord | undefined,
): MockUsageCycleRecord {
  const providerLabel = (input.providerLabel ?? "").trim();
  if (!providerLabel) {
    throw makeError("conflict", "Provider label is required.");
  }
  if (input.periodEndMs < input.periodStartMs) {
    throw makeError("conflict", "Cycle end must not precede cycle start.");
  }
  const pct = input.usedPercent;
  if (
    pct !== undefined &&
    pct !== null &&
    (!Number.isFinite(pct) || pct < 0 || pct > 100)
  ) {
    throw makeError("conflict", "Used percent must be 0..100.");
  }
  const now = Date.now();
  const status = input.status ?? "active";
  const trimOpt = (value?: string | null) => (value ?? "").trim() || undefined;
  return {
    id: (input.id ?? "").trim() || ulid(),
    subscriptionId: trimOpt(input.subscriptionId),
    providerLabel,
    accountLabel: trimOpt(input.accountLabel),
    cycleLabel: (input.cycleLabel ?? "").trim() || "cycle",
    periodStartMs: input.periodStartMs,
    periodEndMs: input.periodEndMs,
    usedPercent: pct ?? undefined,
    tokensTotal: Math.max(0, Math.trunc(input.tokensTotal ?? 0)),
    tokensEffective: input.tokensEffective ?? undefined,
    tokensInput: input.tokensInput ?? undefined,
    tokensCached: input.tokensCached ?? undefined,
    tokensOutput: input.tokensOutput ?? undefined,
    status,
    endedAtMs: status === "active" ? undefined : (input.endedAtMs ?? now),
    note: trimOpt(input.note),
    createdAt: existing?.createdAt || input.createdAt || now,
    updatedAt: now,
  };
}

function estimateMockCycleTokens(
  sub: MockUsageSubscription,
  query: MockUsageCycleEstimateQuery,
  workspaces: readonly Workspace[],
): MockUsageTotals {
  const metrics = generateMockTurnMetrics(Date.now(), 0, workspaces).filter(
    (r) => {
      if (!query.includeExternalLogs && r.source !== "braid") return false;
      if (r.timestampMs < query.fromMs || r.timestampMs > query.toMs)
        return false;
      if (sub.providers.length > 0) {
        const recCanon = mockCanonicalProvider(r.provider);
        const ok = sub.providers.some(
          (p) =>
            p === r.provider ||
            (sub.includeRemote && recCanon === mockCanonicalProvider(p)),
        );
        if (!ok) return false;
      }
      if (sub.modelPatterns.length > 0) {
        const lower = r.model.toLowerCase();
        if (!sub.modelPatterns.some((pat) => lower.includes(pat.toLowerCase())))
          return false;
      }
      return true;
    },
  );
  return mockAggregateTotals(metrics, 0);
}

function normalizeMockUsageSubscription(
  input: MockUsageSubscription,
): MockUsageSubscription {
  const name = (input.name ?? "").trim();
  if (!name) {
    throw makeError("conflict", "Subscription name is required.");
  }
  const billingCycle = input.billingCycle ?? "monthly";
  const anchorDay = Number.isFinite(input.cycleAnchorDay)
    ? Math.trunc(input.cycleAnchorDay)
    : 1;
  if (billingCycle === "weekly") {
    if (anchorDay < 1 || anchorDay > 7) {
      throw makeError("conflict", "Weekly anchor day must be 1..7.");
    }
  } else if (billingCycle !== "customDays" && billingCycle !== "customHours") {
    if (anchorDay < 1 || anchorDay > 31) {
      throw makeError("conflict", "Billing anchor day must be 1..31.");
    }
  }
  if (
    billingCycle === "customDays" &&
    (!input.customCycleDays || input.customCycleDays < 1)
  ) {
    throw makeError("conflict", "Custom cycle days must be >= 1.");
  }
  if (
    billingCycle === "customHours" &&
    (!input.customCycleHours ||
      input.customCycleHours < 1 ||
      input.customCycleHours > 24 * 366)
  ) {
    throw makeError("conflict", "Custom cycle hours must be 1..8784.");
  }
  if (
    input.feeAmount !== undefined &&
    input.feeAmount !== null &&
    (!Number.isFinite(input.feeAmount) || input.feeAmount < 0)
  ) {
    throw makeError("conflict", "Subscription fee must be non-negative.");
  }
  if (
    input.manualUsedPercent !== undefined &&
    input.manualUsedPercent !== null &&
    (!Number.isFinite(input.manualUsedPercent) ||
      input.manualUsedPercent < 0 ||
      input.manualUsedPercent > 100)
  ) {
    throw makeError("conflict", "Manual used percent must be 0..100.");
  }
  const id = (input.id ?? "").trim() || ulid();
  const currency = (input.currency ?? "USD").trim().toUpperCase() || "USD";
  const manualNote = (input.manualNote ?? "").trim() || undefined;
  const cycleAnchorDate = (input.cycleAnchorDate ?? "").trim() || undefined;
  return {
    id,
    name,
    providers: [
      ...new Set((input.providers ?? []).map((p) => p.trim()).filter(Boolean)),
    ],
    includeRemote: input.includeRemote ?? true,
    modelPatterns: [
      ...new Set(
        (input.modelPatterns ?? []).map((p) => p.trim()).filter(Boolean),
      ),
    ],
    billingCycle,
    cycleAnchorDay: Math.max(1, anchorDay),
    customCycleDays: input.customCycleDays ?? undefined,
    cycleAnchorDate,
    feeAmount: input.feeAmount ?? undefined,
    currency,
    tokenQuota: input.tokenQuota ?? undefined,
    turnQuota: input.turnQuota ?? undefined,
    manualUsedPercent: input.manualUsedPercent ?? undefined,
    manualUsedTokens: input.manualUsedTokens ?? undefined,
    manualNote,
    manualUpdatedAt: input.manualUpdatedAt ?? undefined,
    enabled: input.enabled ?? true,
    accountLabel: (input.accountLabel ?? "").trim() || undefined,
    cycleShortLabel: (input.cycleShortLabel ?? "").trim() || undefined,
    customCycleHours:
      billingCycle === "customHours"
        ? (input.customCycleHours ?? undefined)
        : undefined,
  };
}

function mockCanonicalProvider(provider: string): string {
  const trimmed = provider.trim();
  if (trimmed.startsWith("ssh:")) {
    const rest = trimmed.slice(4);
    const sep = rest.indexOf(":");
    if (sep > 0 && sep + 1 < rest.length) {
      return rest.slice(sep + 1);
    }
  }
  return trimmed;
}

function mockLocalDateParts(
  utcMs: number,
  offsetMinutes: number,
): { year: number; month: number; day: number; dayNum: number } {
  const offsetMs = Math.max(-840, Math.min(840, offsetMinutes)) * 60_000;
  const shifted = new Date(utcMs + offsetMs);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const dayNum = Math.floor(Date.UTC(year, month - 1, day) / MOCK_MS_PER_DAY);
  return { year, month, day, dayNum };
}

function mockDayStartUtc(dayNum: number, offsetMinutes: number): number {
  const offsetMs = Math.max(-840, Math.min(840, offsetMinutes)) * 60_000;
  return dayNum * MOCK_MS_PER_DAY - offsetMs;
}

function mockDayEndUtc(dayNum: number, offsetMinutes: number): number {
  const offsetMs = Math.max(-840, Math.min(840, offsetMinutes)) * 60_000;
  return (dayNum + 1) * MOCK_MS_PER_DAY - 1 - offsetMs;
}

function mockFormatDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function mockFormatDayNum(dayNum: number): string {
  const d = new Date(dayNum * MOCK_MS_PER_DAY);
  return mockFormatDate(
    d.getUTCFullYear(),
    d.getUTCMonth() + 1,
    d.getUTCDate(),
  );
}

function mockDaysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function mockClampedMonthDay(
  year: number,
  month: number,
  anchorDay: number,
): number {
  const d = Math.max(1, Math.min(anchorDay, mockDaysInMonth(year, month)));
  return Math.floor(Date.UTC(year, month - 1, d) / MOCK_MS_PER_DAY);
}

function mockAddMonths(
  year: number,
  month: number,
  delta: number,
): { year: number; month: number } {
  const total = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(total / 12);
  const nextMonth = (((total % 12) + 12) % 12) + 1;
  return { year: nextYear, month: nextMonth };
}

function mockParseIsoDate(
  raw?: string | null,
): { year: number; month: number; day: number } | null {
  if (!raw) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > mockDaysInMonth(year, month))
    return null;
  return { year, month, day };
}

function mockComputeBillingCycle(
  sub: MockUsageSubscription,
  refMs: number,
  offsetMinutes: number,
) {
  const {
    year: refY,
    month: refM,
    dayNum: refDay,
  } = mockLocalDateParts(refMs, offsetMinutes);
  let startDay = refDay;
  let endDay = refDay;

  if (sub.billingCycle === "customHours") {
    const periodMs = Math.max(1, sub.customCycleHours ?? 5) * MOCK_MS_PER_HOUR;
    const parsed = mockParseIsoDate(sub.cycleAnchorDate);
    const anchorDay = parsed
      ? Math.floor(
          Date.UTC(parsed.year, parsed.month - 1, parsed.day) / MOCK_MS_PER_DAY,
        )
      : refDay;
    const anchorMs = mockDayStartUtc(anchorDay, offsetMinutes);
    const k = Math.floor((refMs - anchorMs) / periodMs);
    const cycleStartMs = anchorMs + k * periodMs;
    const cycleEndMs = cycleStartMs + periodMs - 1;
    return {
      cycleStartMs,
      cycleEndMs,
      cycleStartDate: mockFormatDayNum(
        mockLocalDateParts(cycleStartMs, offsetMinutes).dayNum,
      ),
      cycleEndDate: mockFormatDayNum(
        mockLocalDateParts(cycleEndMs, offsetMinutes).dayNum,
      ),
    };
  }

  if (sub.billingCycle === "monthly") {
    const anchor = Math.max(1, Math.min(31, sub.cycleAnchorDay || 1));
    const thisStart = mockClampedMonthDay(refY, refM, anchor);
    if (refDay >= thisStart) {
      const next = mockAddMonths(refY, refM, 1);
      startDay = thisStart;
      endDay = mockClampedMonthDay(next.year, next.month, anchor) - 1;
    } else {
      const prev = mockAddMonths(refY, refM, -1);
      startDay = mockClampedMonthDay(prev.year, prev.month, anchor);
      endDay = thisStart - 1;
    }
  } else if (sub.billingCycle === "quarterly") {
    const parsed = mockParseIsoDate(sub.cycleAnchorDate);
    const baseM0 = parsed ? parsed.month - 1 : 0;
    const anchor = Math.max(1, Math.min(31, sub.cycleAnchorDay || 1));
    const refMonths = refY * 12 + (refM - 1);
    const k = Math.floor((refMonths - baseM0) / 3);
    const qMonths = baseM0 + k * 3;
    const qY = Math.floor(qMonths / 12);
    const qM = (((qMonths % 12) + 12) % 12) + 1;
    const cand = mockClampedMonthDay(qY, qM, anchor);
    if (refDay >= cand) {
      const next = mockAddMonths(qY, qM, 3);
      startDay = cand;
      endDay = mockClampedMonthDay(next.year, next.month, anchor) - 1;
    } else {
      const prev = mockAddMonths(qY, qM, -3);
      startDay = mockClampedMonthDay(prev.year, prev.month, anchor);
      endDay = cand - 1;
    }
  } else if (sub.billingCycle === "yearly") {
    const parsed = mockParseIsoDate(sub.cycleAnchorDate);
    const anchorM = parsed ? parsed.month : 1;
    const anchorD = Math.max(1, Math.min(31, sub.cycleAnchorDay || 1));
    const thisStart = mockClampedMonthDay(refY, anchorM, anchorD);
    if (refDay >= thisStart) {
      startDay = thisStart;
      endDay = mockClampedMonthDay(refY + 1, anchorM, anchorD) - 1;
    } else {
      startDay = mockClampedMonthDay(refY - 1, anchorM, anchorD);
      endDay = thisStart - 1;
    }
  } else if (sub.billingCycle === "weekly") {
    const anchorWd = Math.max(1, Math.min(7, sub.cycleAnchorDay || 1));
    const refWd = ((((refDay + 3) % 7) + 7) % 7) + 1;
    const delta = (((refWd - anchorWd) % 7) + 7) % 7;
    startDay = refDay - delta;
    endDay = startDay + 6;
  } else {
    const period = Math.max(1, sub.customCycleDays ?? 30);
    const parsed = mockParseIsoDate(sub.cycleAnchorDate);
    const anchorDayNum = parsed
      ? Math.floor(
          Date.UTC(parsed.year, parsed.month - 1, parsed.day) / MOCK_MS_PER_DAY,
        )
      : mockClampedMonthDay(refY, refM, sub.cycleAnchorDay || 1);
    const k = Math.floor((refDay - anchorDayNum) / period);
    startDay = anchorDayNum + k * period;
    endDay = startDay + period - 1;
  }

  return {
    cycleStartMs: mockDayStartUtc(startDay, offsetMinutes),
    cycleEndMs: mockDayEndUtc(endDay, offsetMinutes),
    cycleStartDate: mockFormatDayNum(startDay),
    cycleEndDate: mockFormatDayNum(endDay),
  };
}

function generateMockTurnMetrics(
  nowMs: number,
  offsetMinutes: number,
  workspaces: readonly Workspace[],
): MockTurnMetric[] {
  const wsPrimary = workspaces[0] ?? { id: "ws-braid", name: "Braid" };
  const wsSecondary = workspaces[1] ?? {
    id: "ws-erow",
    name: "erow-api",
  };
  const { dayNum: today } = mockLocalDateParts(nowMs, offsetMinutes);
  const records: MockTurnMetric[] = [];

  for (let offset = 74; offset >= 0; offset -= 1) {
    const dayNum = today - offset;
    const weekday = ((((dayNum + 3) % 7) + 7) % 7) + 1;
    const wave = ((offset * 7 + 3) % 5) + 1;
    const weekendFactor = weekday >= 6 ? 0.45 : 1.0;
    const noonUtc = mockDayStartUtc(dayNum, offsetMinutes) + 11 * 3_600_000;

    // 1. Braid local agy (Gemini 4 Neon)
    if (offset % 6 !== 4) {
      const turns = Math.max(1, Math.round((2 + (wave % 3)) * weekendFactor));
      for (let i = 0; i < turns; i += 1) {
        const input = Math.round(
          (285_000 + wave * 64_000 + i * 42_000) * weekendFactor,
        );
        const cached = Math.round(input * 0.68);
        const output = Math.round((24_000 + wave * 5_200) * weekendFactor);
        records.push({
          source: "braid",
          provider: "agy",
          model: i % 3 === 2 ? "claude-sonnet-4-6" : "gemini-4-neon",
          workspaceId: wsPrimary.id,
          workspaceName: wsPrimary.name,
          taskKey: `braid:task-agy-${dayNum}-${i % 2}`,
          timestampMs: noonUtc + i * 1_800_000,
          durationMs: 28_000 + i * 9_000,
          inputTokens: input,
          cachedTokens: cached,
          outputTokens: output,
          reasoningTokens: Math.round(output * 0.22),
        });
      }
    }

    // 2. Braid SSH remote agy (merged into agy when mergeRemoteProviders=true)
    if (offset % 3 === 0) {
      const input = 310_000 + wave * 48_000;
      const cached = Math.round(input * 0.62);
      const output = 29_000 + wave * 3_100;
      records.push({
        source: "braid",
        provider: "ssh:ubuntu-dev:agy",
        model: "gemini-4-neon",
        workspaceId: wsSecondary.id,
        workspaceName: wsSecondary.name,
        taskKey: `braid:task-ssh-agy-${dayNum}`,
        timestampMs: noonUtc + 5_400_000,
        durationMs: 41_000,
        inputTokens: input,
        cachedTokens: cached,
        outputTokens: output,
        reasoningTokens: 5_200,
      });
    }

    // 3. Braid Codex (local + ssh remote)
    if (offset % 2 === 0 || weekday <= 5) {
      const isRemote = offset % 5 === 1;
      const input = Math.round((240_000 + wave * 55_000) * weekendFactor);
      const cached = Math.round(input * 0.72);
      const output = Math.round((21_000 + wave * 4_600) * weekendFactor);
      records.push({
        source: "braid",
        provider: isRemote ? "ssh:ubuntu-dev:codex" : "codex",
        model: offset % 4 === 0 ? "gpt-5.2-codex" : "gpt-5.3-codex",
        workspaceId: offset % 3 === 1 ? wsSecondary.id : wsPrimary.id,
        workspaceName: offset % 3 === 1 ? wsSecondary.name : wsPrimary.name,
        taskKey: `braid:task-codex-${dayNum}`,
        timestampMs: noonUtc + 7_200_000,
        durationMs: 36_000,
        inputTokens: input,
        cachedTokens: cached,
        outputTokens: output,
        reasoningTokens: Math.round(output * 0.3),
      });
    }

    // 4. Braid OpenCode & Pi
    if (offset % 3 === 1) {
      const input = 165_000 + wave * 28_000;
      const cached = Math.round(input * 0.54);
      const output = 18_500 + wave * 2_400;
      records.push({
        source: "braid",
        provider: "opencode",
        model: "deepseek-r1",
        workspaceId: wsSecondary.id,
        workspaceName: wsSecondary.name,
        taskKey: `braid:task-oc-${dayNum}`,
        timestampMs: noonUtc + 9_000_000,
        durationMs: 24_000,
        inputTokens: input,
        cachedTokens: cached,
        outputTokens: output,
        reasoningTokens: 4_800,
      });
    }
    if (offset % 4 === 2) {
      const input = 148_000 + wave * 22_000;
      const cached = Math.round(input * 0.61);
      const output = 16_200 + wave * 2_100;
      records.push({
        source: "braid",
        provider: "pi",
        model: "claude-opus-4-6",
        workspaceId: wsPrimary.id,
        workspaceName: wsPrimary.name,
        taskKey: `braid:task-pi-${dayNum}`,
        timestampMs: noonUtc + 10_800_000,
        durationMs: 29_000,
        inputTokens: input,
        cachedTokens: cached,
        outputTokens: output,
        reasoningTokens: 3_900,
      });
    }

    // 5. External read-only CLI logs (Codex / OpenCode / Pi)
    if (offset % 3 === 0) {
      records.push({
        source: "external:codex",
        provider: "codex",
        model: "gpt-5.3-codex",
        workspaceId: "external:codex:cli-scripts",
        workspaceName: "cli-scripts",
        taskKey: `ext:codex:sess-${dayNum}`,
        timestampMs: noonUtc + 14_400_000,
        durationMs: 0,
        inputTokens: 175_000 + wave * 24_000,
        cachedTokens: 112_000 + wave * 12_000,
        outputTokens: 15_400 + wave * 1_800,
        reasoningTokens: 3_200,
      });
    }
    if (offset % 4 === 1) {
      records.push({
        source: "external:opencode",
        provider: "opencode",
        model: "claude-sonnet-4-5",
        workspaceId: "external:opencode:infra-tools",
        workspaceName: "infra-tools",
        taskKey: `ext:opencode:sess-${dayNum}`,
        timestampMs: noonUtc + 16_200_000,
        durationMs: 18_500,
        inputTokens: 132_000 + wave * 19_000,
        cachedTokens: 74_000 + wave * 8_000,
        outputTokens: 12_800 + wave * 1_400,
        reasoningTokens: 1_900,
      });
    }
    if (offset % 5 === 2) {
      records.push({
        source: "external:pi",
        provider: "pi",
        model: "claude-opus-4-6",
        workspaceId: "external:pi:research-notes",
        workspaceName: "research-notes",
        taskKey: `ext:pi:sess-${dayNum}`,
        timestampMs: noonUtc + 18_000_000,
        durationMs: 0,
        inputTokens: 118_000 + wave * 16_000,
        cachedTokens: 69_000 + wave * 9_000,
        outputTokens: 11_200 + wave * 1_200,
        reasoningTokens: 2_100,
      });
    }
  }

  return records;
}

function mockAggregateTotals(
  records: readonly MockTurnMetric[],
  offsetMinutes: number,
): MockUsageTotals {
  let inputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let totalDurationMs = 0;
  const taskSet = new Set<string>();
  const daySet = new Set<number>();

  for (const r of records) {
    inputTokens += r.inputTokens;
    cachedTokens += r.cachedTokens;
    outputTokens += r.outputTokens;
    reasoningTokens += r.reasoningTokens;
    totalDurationMs += r.durationMs;
    taskSet.add(r.taskKey);
    daySet.add(mockLocalDateParts(r.timestampMs, offsetMinutes).dayNum);
  }

  return {
    inputTokens,
    cachedTokens,
    outputTokens,
    reasoningTokens,
    totalTokens: inputTokens + outputTokens,
    turnCount: records.length,
    taskCount: taskSet.size,
    activeDays: daySet.size,
    totalDurationMs,
  };
}

function mockTopModels(records: readonly MockTurnMetric[]): string[] {
  const byModel = new Map<string, number>();
  for (const r of records) {
    byModel.set(
      r.model,
      (byModel.get(r.model) ?? 0) + r.inputTokens + r.outputTokens,
    );
  }
  return [...byModel.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([m]) => m);
}

function buildMockUsageAnalyticsReport(
  query: MockUsageAnalyticsQuery,
  subscriptions: readonly MockUsageSubscription[],
  workspaces: readonly Workspace[],
): MockUsageAnalyticsReport {
  const nowMs = Date.now();
  const offsetMinutes = query.tzOffsetMinutes ?? 0;
  const includeExternalLogs = query.includeExternalLogs ?? true;
  const mergeRemoteProviders = query.mergeRemoteProviders ?? true;

  const today = mockLocalDateParts(nowMs, offsetMinutes);
  const monthStartDay = mockClampedMonthDay(today.year, today.month, 1);
  const defaultFrom = mockDayStartUtc(monthStartDay, offsetMinutes);
  const defaultTo = mockDayEndUtc(today.dayNum, offsetMinutes);
  const rawFrom = query.fromMs ?? defaultFrom;
  const rawTo = query.toMs ?? defaultTo;
  const fromMs = Math.min(rawFrom, rawTo);
  const toMs = Math.max(rawFrom, rawTo);

  const allMetrics = generateMockTurnMetrics(
    nowMs,
    offsetMinutes,
    workspaces,
  ).filter((r) => includeExternalLogs || r.source === "braid");

  const displayProv = (provider: string) =>
    mergeRemoteProviders ? mockCanonicalProvider(provider) : provider;

  const filtered = allMetrics.filter((r) => {
    if (r.timestampMs < fromMs || r.timestampMs > toMs) return false;
    if (query.providerFilter) {
      if (
        r.provider !== query.providerFilter &&
        displayProv(r.provider) !== query.providerFilter
      ) {
        return false;
      }
    }
    if (query.workspaceId && r.workspaceId !== query.workspaceId) return false;
    return true;
  });

  const totals = mockAggregateTotals(filtered, offsetMinutes);

  // byProvider
  const provMap = new Map<string, MockTurnMetric[]>();
  for (const r of filtered) {
    const key = displayProv(r.provider);
    const list = provMap.get(key) ?? [];
    list.push(r);
    provMap.set(key, list);
  }
  const byProvider = [...provMap.entries()]
    .map(([provider, list]) => ({
      provider,
      totals: mockAggregateTotals(list, offsetMinutes),
      models: mockTopModels(list),
    }))
    .sort(
      (a, b) =>
        b.totals.totalTokens - a.totals.totalTokens ||
        a.provider.localeCompare(b.provider),
    );

  // byModel
  const modelMap = new Map<
    string,
    { provider: string; model: string; list: MockTurnMetric[] }
  >();
  for (const r of filtered) {
    const prov = displayProv(r.provider);
    const key = `${prov}\0${r.model}`;
    const entry = modelMap.get(key) ?? {
      provider: prov,
      model: r.model,
      list: [],
    };
    entry.list.push(r);
    modelMap.set(key, entry);
  }
  const byModel = [...modelMap.values()]
    .map(({ provider, model, list }) => ({
      model,
      provider,
      totals: mockAggregateTotals(list, offsetMinutes),
    }))
    .sort(
      (a, b) =>
        b.totals.totalTokens - a.totals.totalTokens ||
        a.model.localeCompare(b.model),
    );

  // byWorkspace
  const wsMap = new Map<
    string,
    { workspaceName: string; list: MockTurnMetric[] }
  >();
  for (const r of filtered) {
    const entry = wsMap.get(r.workspaceId) ?? {
      workspaceName: r.workspaceName,
      list: [],
    };
    entry.list.push(r);
    wsMap.set(r.workspaceId, entry);
  }
  const byWorkspace = [...wsMap.entries()]
    .map(([workspaceId, { workspaceName, list }]) => ({
      workspaceId,
      workspaceName,
      totals: mockAggregateTotals(list, offsetMinutes),
    }))
    .sort(
      (a, b) =>
        b.totals.totalTokens - a.totals.totalTokens ||
        a.workspaceName.localeCompare(b.workspaceName),
    );

  // daily
  const startDayNum = mockLocalDateParts(fromMs, offsetMinutes).dayNum;
  const endDayNum = mockLocalDateParts(toMs, offsetMinutes).dayNum;
  const dailyMap = new Map<number, MockUsageDailyPoint>();
  if (endDayNum >= startDayNum && endDayNum - startDayNum <= 366) {
    for (let d = startDayNum; d <= endDayNum; d += 1) {
      dailyMap.set(d, {
        date: mockFormatDayNum(d),
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        turnCount: 0,
        byProvider: {},
      });
    }
  }
  for (const r of filtered) {
    const d = mockLocalDateParts(r.timestampMs, offsetMinutes).dayNum;
    const pt = dailyMap.get(d) ?? {
      date: mockFormatDayNum(d),
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      turnCount: 0,
      byProvider: {},
    };
    const tok = r.inputTokens + r.outputTokens;
    pt.inputTokens += r.inputTokens;
    pt.cachedTokens += r.cachedTokens;
    pt.outputTokens += r.outputTokens;
    pt.reasoningTokens += r.reasoningTokens;
    pt.totalTokens += tok;
    pt.turnCount += 1;
    const pKey = displayProv(r.provider);
    pt.byProvider[pKey] = (pt.byProvider[pKey] ?? 0) + tok;
    dailyMap.set(d, pt);
  }
  const daily = [...dailyMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, pt]) => pt);

  // sources
  const dedupCounts: Record<string, number> = {
    braid: 0,
    "external:opencode": 3,
    "external:codex": 5,
    "external:pi": 2,
  };
  const sourceOrder = includeExternalLogs
    ? (["braid", "external:codex", "external:opencode", "external:pi"] as const)
    : (["braid"] as const);
  const sources = sourceOrder
    .map((source) => {
      const list = filtered.filter((r) => r.source === source);
      const sess = new Set(list.map((r) => r.taskKey));
      return {
        source,
        turnCount: list.length,
        sessionCount: sess.size,
        totalTokens: list.reduce(
          (sum, r) => sum + r.inputTokens + r.outputTokens,
          0,
        ),
        deduplicatedSessions: dedupCounts[source] ?? 0,
      };
    })
    .filter(
      (s) =>
        s.source === "braid" || s.turnCount > 0 || s.deduplicatedSessions > 0,
    );

  // per-subscription billing-cycle summaries
  const refMs =
    query.toMs !== undefined && query.toMs !== null ? query.toMs - 1 : nowMs;
  const subSummaries: MockSubscriptionUsageSummary[] = subscriptions.map(
    (sub) => {
      const win = mockComputeBillingCycle(sub, refMs, offsetMinutes);
      const matched = allMetrics.filter((r) => {
        if (r.timestampMs < win.cycleStartMs || r.timestampMs > win.cycleEndMs)
          return false;
        if (sub.providers.length > 0) {
          const recCanon = mockCanonicalProvider(r.provider);
          const ok = sub.providers.some(
            (p) =>
              p === r.provider ||
              (sub.includeRemote && recCanon === mockCanonicalProvider(p)),
          );
          if (!ok) return false;
        }
        if (sub.modelPatterns.length > 0) {
          const lower = r.model.toLowerCase();
          const ok = sub.modelPatterns.some((pat) =>
            lower.includes(pat.toLowerCase()),
          );
          if (!ok) return false;
        }
        return true;
      });
      const autoTotals = mockAggregateTotals(matched, offsetMinutes);
      const effectiveTotalTokens =
        autoTotals.totalTokens + (sub.manualUsedTokens ?? 0);
      let quotaUsedPercent: number | null = null;
      if (sub.tokenQuota && sub.tokenQuota > 0) {
        quotaUsedPercent =
          Math.round(
            Math.min(999.9, (effectiveTotalTokens / sub.tokenQuota) * 100) * 10,
          ) / 10;
      } else if (sub.turnQuota && sub.turnQuota > 0) {
        quotaUsedPercent =
          Math.round(
            Math.min(999.9, (autoTotals.turnCount / sub.turnQuota) * 100) * 10,
          ) / 10;
      } else if (
        sub.manualUsedPercent !== undefined &&
        sub.manualUsedPercent !== null
      ) {
        quotaUsedPercent = sub.manualUsedPercent;
      }
      return {
        subscription: structuredClone(sub),
        ...win,
        autoTotals,
        effectiveTotalTokens,
        quotaUsedPercent,
        matchedModels: mockTopModels(matched),
      };
    },
  );

  return {
    generatedAt: nowMs,
    fromMs,
    toMs,
    tzOffsetMinutes: offsetMinutes,
    includeExternalLogs,
    mergeRemoteProviders,
    totals,
    byProvider,
    byModel,
    byWorkspace,
    daily,
    subscriptions: subSummaries,
    sources,
  };
}

const VOICE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VOICE_MAX_WAV_BYTES = 25 * 1024 * 1024;

function defaultMockVoiceConfig(): VoiceConfig {
  return {
    enabled: true,
    engine: "openaiApi",
    apiBaseUrl: "https://api.openai.com/v1",
    apiModel: "whisper-1",
    apiKeyEnv: "OPENAI_API_KEY",
    language: null,
    whisperCliPath: null,
    whisperModelPath: null,
  };
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function normalizeMockVoiceConfig(input: Partial<VoiceConfig>): VoiceConfig {
  const defaults = defaultMockVoiceConfig();
  const engine = input.engine === "whisperCli" ? "whisperCli" : "openaiApi";
  const rawUrl = input.apiBaseUrl ?? defaults.apiBaseUrl;
  const rawModel = input.apiModel ?? defaults.apiModel;
  const rawEnv = input.apiKeyEnv ?? defaults.apiKeyEnv;

  if (
    hasControlChars(rawUrl) ||
    hasControlChars(rawModel) ||
    hasControlChars(rawEnv)
  ) {
    throw makeError(
      "voice_invalid_config",
      "Voice configuration fields must not contain control characters",
    );
  }

  const apiBaseUrl = rawUrl.trim();
  if (engine === "openaiApi" || apiBaseUrl.length > 0) {
    if (!/^https?:\/\/[^\s/@]+/i.test(apiBaseUrl)) {
      throw makeError(
        "voice_invalid_config",
        "apiBaseUrl must start with http:// or https://",
      );
    }
  }

  const apiModel = rawModel.trim();
  if (engine === "openaiApi" && apiModel.length === 0) {
    throw makeError(
      "voice_invalid_config",
      "apiModel must not be empty when using the OpenAI-compatible API engine",
    );
  }

  const apiKeyEnv = rawEnv.trim();
  if (apiKeyEnv.length > 0 && !VOICE_ENV_NAME_RE.test(apiKeyEnv)) {
    throw makeError(
      "voice_invalid_config",
      "apiKeyEnv must be a valid environment variable name matching [A-Za-z_][A-Za-z0-9_]*",
    );
  }

  const trimOpt = (value: string | null | undefined): string | null => {
    const trimmed = (value ?? "").trim();
    return trimmed.length > 0 ? trimmed : null;
  };

  return {
    enabled: input.enabled ?? defaults.enabled,
    engine,
    apiBaseUrl,
    apiModel,
    apiKeyEnv,
    language: trimOpt(input.language),
    whisperCliPath: trimOpt(input.whisperCliPath),
    whisperModelPath: trimOpt(input.whisperModelPath),
  };
}

function probeMockVoiceConfig(input: Partial<VoiceConfig>): VoiceProbeResult {
  let config: VoiceConfig;
  try {
    config = normalizeMockVoiceConfig(input);
  } catch (err) {
    const message =
      err && typeof err === "object" && "message" in err
        ? String((err as { message: unknown }).message)
        : String(err);
    return {
      ready: false,
      engine: input.engine === "whisperCli" ? "whisperCli" : "openaiApi",
      summary: message,
      resolvedExecutable: null,
      apiKeyEnvSet: false,
      modelExists: false,
      detail: null,
    };
  }

  if (config.engine === "openaiApi") {
    if (!config.apiKeyEnv) {
      return {
        ready: true,
        engine: "openaiApi",
        summary: `Ready (${config.apiModel}, unauthenticated local endpoint)`,
        resolvedExecutable: null,
        apiKeyEnvSet: false,
        modelExists: false,
        detail: `${config.apiBaseUrl.replace(/\/+$/, "")}/audio/transcriptions`,
      };
    }
    return {
      ready: true,
      engine: "openaiApi",
      summary: `Ready (${config.apiModel})`,
      resolvedExecutable: null,
      apiKeyEnvSet: true,
      modelExists: false,
      detail: `${config.apiBaseUrl.replace(/\/+$/, "")}/audio/transcriptions`,
    };
  }

  const resolvedExecutable =
    config.whisperCliPath || "/usr/local/bin/whisper-cli";
  const modelExists = Boolean(config.whisperModelPath);
  return {
    ready: modelExists,
    engine: "whisperCli",
    summary: modelExists
      ? "Local whisper-cli and model are ready"
      : "GGML model file was not found",
    resolvedExecutable,
    apiKeyEnvSet: false,
    modelExists,
    detail: modelExists
      ? resolvedExecutable
      : "Configure the absolute path to a downloaded ggml-*.bin model file.",
  };
}

function transcribeMockVoice(
  config: VoiceConfig,
  input: VoiceTranscribeInput,
): VoiceTranscribeResult {
  if (!config.enabled) {
    throw makeError("voice_disabled", "Voice input is disabled in settings");
  }
  const normalized = normalizeMockVoiceConfig(config);
  const rawB64 = (input.audioWavBase64 ?? "").replace(/\s+/g, "");
  if (!rawB64) {
    throw makeError("voice_invalid_audio", "Audio payload is empty");
  }
  let binary: string;
  try {
    binary = atob(rawB64);
  } catch {
    throw makeError(
      "voice_invalid_audio",
      "Audio payload contains invalid Base64 characters",
    );
  }
  if (binary.length > VOICE_MAX_WAV_BYTES) {
    throw makeError(
      "voice_invalid_audio",
      "Audio payload exceeds maximum allowed size of 25 MiB",
    );
  }
  if (
    binary.length < 12 ||
    binary.slice(0, 4) !== "RIFF" ||
    binary.slice(8, 12) !== "WAVE"
  ) {
    throw makeError(
      "voice_invalid_audio",
      "Audio payload is not a valid WAV file (expected RIFF....WAVE header)",
    );
  }

  const effectiveLang = (input.language ?? normalized.language ?? null) || null;
  const text =
    effectiveLang === "en"
      ? "Please review the authentication middleware and add regression tests."
      : "请帮我检查当前改动并补充对应的单元测试。";

  return {
    text,
    engine: normalized.engine,
    durationMs: 120,
    language: effectiveLang,
  };
}

interface MockQualitySeedTask {
  workspaceId: string;
  provider: string;
  category: Exclude<TaskCategoryTag, "all">;
  daysAgo: number;
  turns: number;
  ttftMs: number;
  durationMs: number;
  failed: boolean;
  corrections: number;
  compareParticipated: boolean;
  compareWon: boolean;
  checkRan: boolean;
  firstPassOk: boolean;
  compacted: boolean;
}

const MOCK_QUALITY_CATEGORIES: readonly Exclude<TaskCategoryTag, "all">[] = [
  "rust",
  "frontend",
  "backend",
  "docs",
  "general",
];

function createMockQualitySeedTasks(): MockQualitySeedTask[] {
  const rows: MockQualitySeedTask[] = [];
  // ws-braid: 12 Rust tasks for codex (11/12 first-pass check -> 92%, 4/5 compare wins -> 80%).
  const codexRustDays = [1, 2, 3, 5, 6, 9, 11, 14, 17, 20, 23, 27];
  codexRustDays.forEach((daysAgo, idx) => {
    rows.push({
      workspaceId: "ws-braid",
      provider: "codex",
      category: "rust",
      daysAgo,
      turns: idx % 3 === 0 ? 2 : 1,
      ttftMs: 1150 + (idx % 5) * 140,
      durationMs: 14_000 + (idx % 4) * 2_800,
      failed: idx === 9,
      corrections: idx % 3 === 0 ? 1 : idx === 4 ? 2 : 0,
      compareParticipated: idx < 5,
      compareWon: idx < 4,
      checkRan: true,
      firstPassOk: idx !== 6,
      compacted: idx === 10,
    });
  });

  // ws-braid: 3 Rust tasks for agy (moderate performance compared to codex).
  [2, 12, 22].forEach((daysAgo, idx) => {
    rows.push({
      workspaceId: "ws-braid",
      provider: "agy",
      category: "rust",
      daysAgo,
      turns: 2,
      ttftMs: 1050 + idx * 120,
      durationMs: 19_500 + idx * 2_500,
      failed: idx === 1,
      corrections: idx === 1 ? 2 : 1,
      compareParticipated: idx < 2,
      compareWon: false,
      checkRan: true,
      firstPassOk: idx === 0,
      compacted: idx === 2,
    });
  });

  // ws-braid: 6 Frontend tasks for agy (high-confidence leader for frontend).
  [1, 3, 5, 6, 15, 24].forEach((daysAgo, idx) => {
    rows.push({
      workspaceId: "ws-braid",
      provider: "agy",
      category: "frontend",
      daysAgo,
      turns: idx % 2 === 0 ? 1 : 2,
      ttftMs: 920 + (idx % 3) * 160,
      durationMs: 12_500 + (idx % 3) * 2_100,
      failed: false,
      corrections: idx % 2 === 0 ? 0 : 1,
      compareParticipated: idx < 4,
      compareWon: idx < 3,
      checkRan: true,
      firstPassOk: idx !== 4,
      compacted: false,
    });
  });

  // ws-braid: 2 Rust tasks for claude (< 3 samples -> forced lowConfidence = true).
  [4, 18].forEach((daysAgo, idx) => {
    rows.push({
      workspaceId: "ws-braid",
      provider: "claude",
      category: "rust",
      daysAgo,
      turns: 1,
      ttftMs: 1650 + idx * 180,
      durationMs: 21_000 + idx * 1_500,
      failed: false,
      corrections: 0,
      compareParticipated: false,
      compareWon: false,
      checkRan: true,
      firstPassOk: true,
      compacted: false,
    });
  });

  // ws-braid: 3 Docs tasks for opencode (inside 30d window).
  [5, 16, 26].forEach((daysAgo, idx) => {
    rows.push({
      workspaceId: "ws-braid",
      provider: "opencode",
      category: "docs",
      daysAgo,
      turns: 1,
      ttftMs: 1320 + idx * 90,
      durationMs: 9_800 + idx * 900,
      failed: false,
      corrections: idx === 2 ? 1 : 0,
      compareParticipated: false,
      compareWon: false,
      checkRan: false,
      firstPassOk: false,
      compacted: false,
    });
  });

  // ws-erow-api: 6 Backend tasks for codex (matches defaultProvider: "codex"), 2 for agy (lowConfidence).
  [2, 4, 8, 13, 19, 25].forEach((daysAgo, idx) => {
    rows.push({
      workspaceId: "ws-erow-api",
      provider: "codex",
      category: "backend",
      daysAgo,
      turns: idx % 3 === 0 ? 2 : 1,
      ttftMs: 1280 + (idx % 3) * 140,
      durationMs: 16_200 + (idx % 3) * 1_800,
      failed: false,
      corrections: idx === 3 ? 1 : 0,
      compareParticipated: idx < 3,
      compareWon: idx < 2,
      checkRan: true,
      firstPassOk: idx !== 5,
      compacted: false,
    });
  });
  [6, 21].forEach((daysAgo, idx) => {
    rows.push({
      workspaceId: "ws-erow-api",
      provider: "agy",
      category: "backend",
      daysAgo,
      turns: 2,
      ttftMs: 1180 + idx * 100,
      durationMs: 17_400,
      failed: idx === 1,
      corrections: 1,
      compareParticipated: false,
      compareWon: false,
      checkRan: true,
      firstPassOk: idx === 0,
      compacted: false,
    });
  });

  // Historical tasks (> 90 days ago) so "All Time" (days = 0) differs from 30d/90d windows.
  [115, 130].forEach((daysAgo, idx) => {
    rows.push({
      workspaceId: "ws-braid",
      provider: "codex",
      category: "general",
      daysAgo,
      turns: 1,
      ttftMs: 1480 + idx * 60,
      durationMs: 13_000,
      failed: false,
      corrections: 0,
      compareParticipated: false,
      compareWon: false,
      checkRan: false,
      firstPassOk: false,
      compacted: false,
    });
  });

  return rows;
}

function mockMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return Math.floor((sorted[mid - 1] + sorted[mid]) / 2);
}

function mockRound(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function computeMockQuotaHealth(
  cycles: readonly MockUsageCycleRecord[],
  subscriptions: readonly MockUsageSubscription[],
  nowMs: number,
): Map<string, boolean> {
  const subsById = new Map(subscriptions.map((s) => [s.id, s]));
  const maxUsed = new Map<string, number>();

  for (const cycle of cycles) {
    if (cycle.status !== "active" || cycle.periodEndMs <= nowMs) continue;
    if (cycle.usedPercent === undefined || cycle.usedPercent === null) continue;
    const targets = new Set<string>();
    const sub = cycle.subscriptionId
      ? subsById.get(cycle.subscriptionId)
      : undefined;
    if (sub && sub.providers.length > 0) {
      for (const p of sub.providers) targets.add(mockCanonicalProvider(p));
    } else {
      const lower = cycle.providerLabel.toLowerCase();
      if (lower.includes("codex") || lower.includes("chatgpt"))
        targets.add("codex");
      else if (lower.includes("antigravity") || lower === "agy")
        targets.add("agy");
      else if (lower.includes("claude")) targets.add("claude");
      else if (lower.includes("opencode")) targets.add("opencode");
      else if (lower === "pi" || lower.includes("pi agent")) targets.add("pi");
    }
    for (const prov of targets) {
      const prev = maxUsed.get(prov);
      if (prev === undefined || cycle.usedPercent > prev) {
        maxUsed.set(prov, cycle.usedPercent);
      }
    }
  }

  const health = new Map<string, boolean>();
  for (const [prov, pct] of maxUsed.entries()) {
    health.set(prov, pct < 90);
  }
  return health;
}

function aggregateMockQualityMetrics(
  rows: readonly MockQualitySeedTask[],
): AgentQualityMetric[] {
  const byProvider = new Map<string, MockQualitySeedTask[]>();
  for (const row of rows) {
    const list = byProvider.get(row.provider) ?? [];
    list.push(row);
    byProvider.set(row.provider, list);
  }

  const metrics: AgentQualityMetric[] = [];
  for (const [provider, list] of byProvider.entries()) {
    const sampleTasks = list.length;
    const sampleTurns = list.reduce((sum, item) => sum + item.turns, 0);
    const lowConfidence = sampleTasks < 3;
    const failedCount = list.filter((item) => item.failed).length;
    const totalCorrections = list.reduce(
      (sum, item) => sum + item.corrections,
      0,
    );
    const compareItems = list.filter((item) => item.compareParticipated);
    const compareWins = compareItems.filter((item) => item.compareWon).length;
    const checkItems = list.filter((item) => item.checkRan);
    const firstPassHits = checkItems.filter((item) => item.firstPassOk).length;
    const compactedCount = list.filter((item) => item.compacted).length;

    metrics.push({
      provider,
      sampleTasks,
      sampleTurns,
      lowConfidence,
      medianFirstResponseMs: mockMedian(list.map((item) => item.ttftMs)),
      medianTurnDurationMs: mockMedian(list.map((item) => item.durationMs)),
      taskFailureRate: mockRound(failedCount / sampleTasks, 4),
      avgCorrectionTurns: mockRound(totalCorrections / sampleTasks, 2),
      compareAdoptionRate:
        compareItems.length > 0
          ? mockRound(compareWins / compareItems.length, 4)
          : null,
      compareSampleCount: compareItems.length,
      firstPassCheckRate:
        checkItems.length > 0
          ? mockRound(firstPassHits / checkItems.length, 4)
          : null,
      checkSampleCount: checkItems.length,
      compactionRate: mockRound(compactedCount / sampleTasks, 4),
    });
  }

  metrics.sort((a, b) => {
    if (a.lowConfidence !== b.lowConfidence) return a.lowConfidence ? 1 : -1;
    if (b.sampleTasks !== a.sampleTasks) return b.sampleTasks - a.sampleTasks;
    if (a.taskFailureRate !== b.taskFailureRate)
      return a.taskFailureRate - b.taskFailureRate;
    return a.provider.localeCompare(b.provider);
  });
  return metrics;
}

function scoreMockQualityMetric(
  metric: AgentQualityMetric,
  quotaHealthy: boolean | null,
): number {
  let sum = (1 - metric.taskFailureRate) * 0.3;
  let weight = 0.3;
  if (
    metric.firstPassCheckRate !== null &&
    metric.firstPassCheckRate !== undefined &&
    metric.checkSampleCount >= 2
  ) {
    sum += metric.firstPassCheckRate * 0.28;
    weight += 0.28;
  }
  if (
    metric.compareAdoptionRate !== null &&
    metric.compareAdoptionRate !== undefined &&
    metric.compareSampleCount >= 2
  ) {
    sum += metric.compareAdoptionRate * 0.17;
    weight += 0.17;
  }
  sum += (1 / (1 + metric.avgCorrectionTurns / 2)) * 0.13;
  weight += 0.13;
  if (
    metric.medianFirstResponseMs !== null &&
    metric.medianFirstResponseMs !== undefined
  ) {
    sum += (1 / (1 + metric.medianFirstResponseMs / 8000)) * 0.07;
    weight += 0.07;
  }
  sum += (1 - metric.compactionRate) * 0.05;
  weight += 0.05;
  const base = weight > 0 ? sum / weight : 0;
  return quotaHealthy === false ? base * 0.85 : base;
}

function pickMockQualityRecommendation(
  metrics: readonly AgentQualityMetric[],
  category: TaskCategoryTag,
  workspaceScoped: boolean,
  quotaHealth: Map<string, boolean>,
  isEnabled: (provider: string) => boolean,
): AgentRecommendation | null {
  let winner: AgentQualityMetric | null = null;
  let bestScore = -1;
  let winnerQuota: boolean | null = null;

  for (const metric of metrics) {
    if (metric.sampleTasks < 3 || metric.lowConfidence) continue;
    if (!isEnabled(metric.provider)) continue;
    const qh = quotaHealth.has(metric.provider)
      ? (quotaHealth.get(metric.provider) ?? null)
      : null;
    const score = scoreMockQualityMetric(metric, qh);
    if (
      winner === null ||
      score > bestScore + 1e-6 ||
      (Math.abs(score - bestScore) <= 1e-6 &&
        metric.sampleTasks > winner.sampleTasks)
    ) {
      winner = metric;
      bestScore = score;
      winnerQuota = qh;
    }
  }

  if (!winner) return null;

  let headlineMetric = "taskSuccessRate";
  let headlineValue = `${Math.round((1 - winner.taskFailureRate) * 100)}%`;
  if (
    winner.firstPassCheckRate !== null &&
    winner.firstPassCheckRate !== undefined &&
    winner.checkSampleCount >= 3
  ) {
    headlineMetric = "firstPassCheckRate";
    headlineValue = `${Math.round(winner.firstPassCheckRate * 100)}%`;
  } else if (
    winner.compareAdoptionRate !== null &&
    winner.compareAdoptionRate !== undefined &&
    winner.compareSampleCount >= 3
  ) {
    headlineMetric = "compareAdoptionRate";
    headlineValue = `${Math.round(winner.compareAdoptionRate * 100)}%`;
  }

  return {
    provider: winner.provider,
    category,
    workspaceScoped,
    sampleTasks: winner.sampleTasks,
    lowConfidence: false,
    headlineMetric,
    headlineValue,
    reason: `${winner.provider} reached ${headlineValue} (${headlineMetric}) across ${winner.sampleTasks} tasks`,
    quotaHealthy: winnerQuota,
  };
}

function computeMockAgentQualityReport(
  query: AgentQualityQuery,
  cycles: readonly MockUsageCycleRecord[],
  subscriptions: readonly MockUsageSubscription[],
  isEnabled: (provider: string) => boolean,
): AgentQualityReport {
  const nowMs = Date.now();
  const windowDays = query.days ?? 30;
  const workspaceId = query.workspaceId?.trim() || null;
  const category: TaskCategoryTag = query.category ?? "all";

  const scoped = createMockQualitySeedTasks().filter((item) => {
    if (workspaceId && item.workspaceId !== workspaceId) return false;
    if (windowDays > 0 && item.daysAgo > windowDays) return false;
    return true;
  });

  const quotaHealth = computeMockQuotaHealth(cycles, subscriptions, nowMs);

  const categoryBreakdown: CategoryQualitySummary[] = [];
  for (const cat of MOCK_QUALITY_CATEGORIES) {
    const catRows = scoped.filter((item) => item.category === cat);
    if (catRows.length === 0) continue;
    const catMetrics = aggregateMockQualityMetrics(catRows);
    const top = pickMockQualityRecommendation(
      catMetrics,
      cat,
      Boolean(workspaceId),
      quotaHealth,
      isEnabled,
    );
    categoryBreakdown.push({
      category: cat,
      totalTasks: catRows.length,
      metrics: catMetrics,
      topProvider: top?.provider ?? null,
    });
  }
  categoryBreakdown.sort((a, b) => b.totalTasks - a.totalTasks);

  const activeRows =
    category === "all"
      ? scoped
      : scoped.filter((item) => item.category === category);
  const metrics = aggregateMockQualityMetrics(activeRows);

  let recommendation: AgentRecommendation | null;
  if (category !== "all") {
    recommendation = pickMockQualityRecommendation(
      metrics,
      category,
      Boolean(workspaceId),
      quotaHealth,
      isEnabled,
    );
  } else {
    const dominant = categoryBreakdown.find(
      (entry) =>
        entry.category !== "general" &&
        activeRows.length > 0 &&
        entry.totalTasks * 100 >= activeRows.length * 60,
    );
    recommendation =
      (dominant
        ? pickMockQualityRecommendation(
            dominant.metrics,
            dominant.category,
            Boolean(workspaceId),
            quotaHealth,
            isEnabled,
          )
        : null) ??
      pickMockQualityRecommendation(
        metrics,
        "all",
        Boolean(workspaceId),
        quotaHealth,
        isEnabled,
      );
  }

  return {
    generatedAt: nowMs,
    windowDays,
    workspaceId,
    category,
    totalTasks: activeRows.length,
    metrics,
    categoryBreakdown,
    recommendation,
  };
}
