import type {
  AdoptComparisonInput,
  AdoptComparisonResult,
  Comparison,
  ComparisonId,
  ContentBlock,
  CreateComparisonInput,
  CreateScheduleInput,
  CreateTaskInput,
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
  GitStatus,
  MergeStrategy,
  Notification,
  PendingApproval,
  PermissionOption,
  ProviderConfig,
  ProviderEnvEntry,
  ProviderId,
  ProviderInfo,
  ProviderUpdateInfo,
  ScheduledTask,
  ScheduledTaskRun,
  Settings,
  SshHostConfig,
  Task,
  TaskEvent,
  TaskEventEnvelope,
  TaskFilter,
  TaskId,
  TaskPatch,
  TerminalId,
  TurnId,
  UpdateSchedulePatch,
  Workspace,
  WorkspaceId,
  WorkspaceOpenTarget,
  WorkspacePatch,
  WorktreePruneResult,
} from "@braid/protocol-ts";
import { ulid } from "ulid";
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
}

interface ActiveTurnControl {
  turnId: TurnId;
  cancelled: boolean;
  aborted: boolean;
  cancelWaiters: Set<() => void>;
  pendingPermissions: Map<string, (optionId: string) => void>;
  earlyPermissions: Map<string, string>;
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
  return {
    processMode,
    executable,
    extraArgs,
    env,
    enabled: record.enabled !== false,
    disabledModels,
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
    default:
      return structuredClone(event);
  }
}

/** Creates an in-memory fixture-backed mock implementing the full {@link BraidApi}. */
export function createMockApi(options?: MockApiOptions): BraidApi {
  const speed = sanitizeSpeed(options?.speed);
  const seed = createSeedState();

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
  const rotationByTask = new Map<TaskId, number>();
  const turnCountByTask = new Map<TaskId, number>();
  const usedItemIdsByTask = new Map<TaskId, Set<string>>();
  const activeTurns = new Map<TaskId, ActiveTurnControl>();
  const terminals = new Map<TerminalId, MockTerminal>();
  const providerConfigs = loadPersistedProviderConfigs();
  const installedVersions = new Map<ProviderId, string>();
  const updatingProviders = new Set<ProviderId>();
  let settings = loadPersistedSettings(seed.settings);
  const initialSchedules = createInitialMockSchedules(Date.now());
  const schedules = new Map<string, ScheduledTask>(
    initialSchedules.schedules.map((item) => [item.id, item]),
  );
  const scheduleRuns = initialSchedules.runsBySchedule;
  const comparisons = new Map<ComparisonId, Comparison>(
    seed.comparisons.map((item) => [item.id, structuredClone(item)]),
  );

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
    const currentRotation = rotationByTask.get(task.id) ?? 0;
    const { scenario, nextRotationIndex } = resolveScenarioName(
      content,
      currentRotation,
    );
    const steps = await loadScenarioSteps(scenario);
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
    };
    activeTurns.set(task.id, control);

    task.status = "running";
    task.unread = false;
    task.updatedAt = Date.now();
    emitTaskUpdated(task);

    void runFixtureTurn(task, turnId, scenario, steps, content, control);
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
  }

  function providerKind(id: string) {
    return id.startsWith("ssh:") ? id.split(":")[2] : id;
  }

  function parseRemoteProviderId(
    id: string,
  ): { hostId: string; kind: "agy" | "codex" } | null {
    if (!id.startsWith("ssh:")) return null;
    const rest = id.slice(4);
    const sep = rest.indexOf(":");
    if (sep <= 0) return null;
    const hostId = rest.slice(0, sep);
    const kind = rest.slice(sep + 1);
    if (kind !== "agy" && kind !== "codex") return null;
    return { hostId, kind };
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

  function isProviderEffectivelyEnabled(id: string): boolean {
    const cfg = providerConfigs.get(id) ?? defaultProviderConfig();
    const remote = parseRemoteProviderId(id);
    if (remote) {
      const host = sshHosts.get(remote.hostId);
      return Boolean(host?.enabled) && cfg.enabled;
    }
    return cfg.enabled;
  }

  function buildRemoteProviderInfo(
    host: SshHostConfig,
    kind: "agy" | "codex",
  ): ProviderInfo | null {
    const base = seedProviders.get(kind);
    if (!base) return null;
    const id = `ssh:${host.id}:${kind}`;
    const displayName = `${kind === "agy" ? "Antigravity" : "Codex"} · ${host.name}`;
    const cfg = providerConfigs.get(id) ?? defaultProviderConfig();
    if (!host.enabled || !cfg.enabled) {
      return makeDisabledProviderInfo(id, displayName);
    }
    return {
      ...structuredClone(base),
      id,
      displayName,
      version: installedVersions.get(id) ?? base.version,
      executable:
        cfg.executable ??
        (kind === "agy" ? host.agyCommand : host.codexCommand) ??
        kind,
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
    const kind = parseRemoteProviderId(id)?.kind ?? id;
    const latestVersion = currentVersion
      ? kind === "codex"
        ? "0.175.0"
        : ["agy", "opencode", "pi"].includes(kind)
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
      remoteHostId !== (ws.sshHostId ?? null) ||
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
      cwd: reuse ? reuse.cwd : worktree ? worktree.path : ws.path,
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

  const mockApi: BraidApi = {
    sshHostList: async () => structuredClone([...sshHosts.values()]),
    sshHostSave: async (host) => {
      validateSshHost(host);
      sshHosts.set(host.id, structuredClone(host));
      for (const kind of ["agy", "codex"] as const) {
        const provider = buildRemoteProviderInfo(host, kind);
        if (provider) {
          providers.set(provider.id, provider);
          emitProviderUpdated(provider);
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
        error: reachable
          ? null
          : "SSH 连接失败，请检查主机地址及本机 SSH 配置。",
      };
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
      [...providers.values()].map((item) => structuredClone(item)),

    providerListExternalSessions: async (providerId, workspaceId) =>
      seed.externalSessions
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
      if (remote) {
        const host = sshHosts.get(remote.hostId);
        if (host) {
          const refreshed =
            existing.statusDetail === "已停用"
              ? (buildRemoteProviderInfo(host, remote.kind) ?? existing)
              : {
                  ...existing,
                  executable:
                    providerConfigs.get(providerId)?.executable ??
                    (remote.kind === "agy"
                      ? host.agyCommand
                      : host.codexCommand) ??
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

    providerModels: async (providerId, _refresh) => {
      if (!providers.has(providerId)) {
        throw makeError("not_found", `Provider '${providerId}' not found`);
      }
      if (!isProviderEffectivelyEnabled(providerId)) {
        return [];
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

    providerConfigGet: async (providerId) => {
      const id = providerId.trim();
      if (id.length === 0) {
        throw makeError("invalid_path", "Provider ID cannot be empty");
      }
      return structuredClone(
        providerConfigs.get(id) ?? defaultProviderConfig(),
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
        sshHosts.has(remote.hostId) &&
        sanitized.executable !== null &&
        !isValidRemoteCommand(sanitized.executable)
      ) {
        throw makeError(
          "invalid_path",
          "远端 Agent 命令须为命令名或 POSIX 绝对路径。",
        );
      }
      providerConfigs.set(id, sanitized);
      savePersistedProviderConfigs(providerConfigs);

      if (remote) {
        const host = sshHosts.get(remote.hostId);
        if (host) {
          const existing = providers.get(id);
          if (!host.enabled || !sanitized.enabled) {
            const disabled = makeDisabledProviderInfo(
              id,
              existing?.displayName ??
                `${remote.kind === "agy" ? "Antigravity" : "Codex"} · ${host.name}`,
            );
            providers.set(id, disabled);
            emitProviderUpdated(disabled);
          } else if (existing && existing.statusDetail !== "已停用") {
            const updated: ProviderInfo = {
              ...existing,
              executable:
                sanitized.executable ??
                (remote.kind === "agy" ? host.agyCommand : host.codexCommand) ??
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

    taskHandoffPreview: async (taskId) => {
      const source = requireTask(taskId);
      const scratch = isScratchWorkspaceId(source.workspaceId);
      const workspace = scratch
        ? scratchWorkspace
        : requireWorkspace(source.workspaceId);
      const history = eventsByTask.get(taskId) ?? [];
      const latest = [...history].reverse();
      const goal = history.find(
        ({ event }) => event.type === "turnStarted",
      )?.event;
      const goalText =
        goal?.type === "turnStarted"
          ? goal.content
              .map((block) =>
                "text" in block
                  ? block.text.text
                  : "fileRef" in block
                    ? block.fileRef.path
                    : "〔图片附件〕",
              )
              .join("\n")
              .slice(0, 1600)
          : source.title;
      const plan = latest.find(
        ({ event }) => event.type === "planUpdated",
      )?.event;
      const reply = latest.find(
        ({ event }) => event.type === "messageDone",
      )?.event;
      const replyText =
        reply?.type === "messageDone"
          ? history
              .map(({ event }) =>
                event.type === "messageDelta" && event.itemId === reply.itemId
                  ? event.text
                  : "",
              )
              .join("")
              .slice(0, 1600)
          : "";
      const planText =
        plan?.type === "planUpdated"
          ? plan.entries
              .map(
                ({ status, content }) =>
                  `- ${status === "completed" ? "[x]" : "[ ]"} ${status === "inProgress" ? "（进行中）" : ""}${content}`,
              )
              .join("\n")
          : "";
      const summary = [`## 原任务目标\n\n${goalText}`, "## 已完成进展"];
      if (planText) summary.push(`最近一次计划\n\n${planText}`);
      summary.push(
        replyText
          ? `最近一次 Agent 回复\n\n${replyText}`
          : "暂无已完成的 Agent 回复。",
      );
      const diffs = scratch ? [] : await mockApi.diffTask(taskId);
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
        summary.push(`## 当前代码改动\n\n${list || "暂无改动。"}`);
        if (diffs.length)
          summary.push(
            inline
              ? `~~~diff\n${patch.trimEnd()}\n~~~`
              : "请在任务目录中按需查看完整 diff。",
          );
      }
      summary.push(
        "## 补充说明\n\n<!-- 在此填写下一步、验收条件或注意事项。 -->",
      );
      return {
        title: `${source.title} · 转交`,
        summary: summary.join("\n\n"),
        changedFiles: diffs.map(({ path }) => path),
        hasWorktree: Boolean(source.worktree),
        canCreateWorktree: !scratch && workspace.isGit && !workspace.sshHostId,
      };
    },

    taskHandoff: async (input) => {
      const source = requireTask(input.sourceTaskId);
      const active = ["running", "starting", "awaitingApproval"];
      if (
        active.includes(source.status) ||
        [...tasks.values()].some(
          (task) =>
            task.id !== source.id &&
            task.workspaceId === source.workspaceId &&
            task.cwd === source.cwd &&
            active.includes(task.status),
        )
      ) {
        throw makeError("conflict", "请等待当前目录的任务结束，再转交。");
      }
      if (!input.handoffPrompt.trim())
        throw makeError("invalid_input", "请填写交接说明。");
      const workspace = isScratchWorkspaceId(source.workspaceId)
        ? scratchWorkspace
        : requireWorkspace(source.workspaceId);
      const remote = parseRemoteProviderId(input.targetProvider);
      const provider = remote
        ? buildRemoteProviderInfo(requireSshHost(remote.hostId), remote.kind)
        : seedProviders.get(input.targetProvider);
      if (
        (remote?.hostId ?? null) !== (workspace.sshHostId ?? null) ||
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
      return startPromptOnTask(task, content);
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

      const turnId = control?.turnId ?? "turn-seed-await-1";
      emitTaskEvent(task, turnId, {
        type: "permissionResolved",
        requestId,
        optionId,
        byPolicy: false,
      });

      const hasOtherPending = [...pendingApprovals.values()].some(
        (item) => item.taskId === taskId,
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
      }
    },

    approvalListPending: async () =>
      [...pendingApprovals.values()].map((item) => structuredClone(item)),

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
      requireTask(taskId);
      if (isUnsafeRelativePath(path)) {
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
        return { binary: true, size: entry.size };
      }
      return { text: entry.text ?? "", binary: false, size: entry.size };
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
            return ws?.sshHostId
              ? p.id.startsWith(`ssh:${ws.sshHostId}:`)
              : !p.id.startsWith("ssh:");
          });
          const providerId =
            schedule.provider ??
            ws?.defaultProvider ??
            settings.defaultProvider ??
            allReady[0]?.id ??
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
      if (input.candidates.length < 2 || input.candidates.length > 4) {
        throw makeError(
          "conflict",
          "对比至少需要 2 个候选方案，最多支持 4 个。",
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
        if (remoteHostId !== (ws.sshHostId ?? null)) {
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
      if (deleteTasks) {
        for (const taskId of taskIds) {
          if (tasks.has(taskId)) {
            await mockApi.taskDelete(taskId);
          }
        }
      }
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
      const id = `acp:${config.id}`;
      const previous = customAcp.get(config.id);
      if (
        previous &&
        (previous.command !== config.command ||
          previous.processMode !== config.processMode ||
          JSON.stringify(previous.args) !== JSON.stringify(config.args) ||
          JSON.stringify(previous.env) !== JSON.stringify(config.env))
      ) {
        ensureCustomIdle(id, "修改启动配置");
      }
      const settings = providerConfigs.get(id) ?? defaultProviderConfig();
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
      const id = `acp:${validated}`;
      ensureCustomIdle(id, "删除该自定义 Agent");
      customAcp.delete(validated);
      providers.delete(id);
      seedProviders.delete(id);
      delete seed.modelsByProvider[id];
      providerConfigs.delete(id);
      savePersistedProviderConfigs(providerConfigs);
      persistCustomAcp();
    },
  };

  const customAcp = new Map<string, CustomAcpDefinition>();
  const storageKey = "braid:mock:custom-acp-providers";
  const persistDefinitions =
    import.meta.env?.MODE === "mock" && typeof localStorage !== "undefined";

  function putCustomAcp(config: CustomAcpDefinition): ProviderInfo {
    const id = `acp:${config.id}`;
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
    const info = config.enabled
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
        const id = `acp:${config.id}`;
        const settings = providerConfigs.get(id) ?? defaultProviderConfig();
        providerConfigs.set(id, {
          ...settings,
          enabled: config.enabled,
          processMode: config.processMode,
        });
        putCustomAcp(config);
      }
    } catch {
      // Ignore invalid browser preview state.
    }
  }

  const setProviderConfig = mockApi.providerConfigSet;
  mockApi.providerConfigSet = async (providerId, input) => {
    const id = providerId.trim();
    if (!id.startsWith("acp:")) return setProviderConfig(id, input);
    const config = customAcp.get(id.slice(4));
    if (!config) throw makeError("not_found", "自定义 ACP Agent 不存在。");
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
  };
}
