import type {
  ContentBlock,
  FileChangeKind,
  FileLocation,
  ModeInfo,
  ModelInfo,
  NoticeLevel,
  PermissionOption,
  PlanEntry,
  QuestionAnswer,
  QuestionItem,
  QuestionReplyMode,
  SlashCommand,
  StopReason,
  TaskEventEnvelope,
  TokenUsage,
  ToolKind,
  ToolOutput,
  ToolStatus,
} from "@braid/protocol-ts";
import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { t } from "../i18n";
import { api } from "../lib/ipc";
import { useTasksStore } from "./tasks";

interface TranscriptItemBase {
  /** Stable key used by both the reducer index and virtual rows. */
  id: string;
  /** Last event sequence that changed this item. */
  seq: number;
  /** Original sequence for a row folded from more than one event. */
  firstSeq?: number;
  /** Timestamp of the event that created or last updated this item. */
  ts: number;
  turnId: string | null;
}

export interface TranscriptUserItem extends TranscriptItemBase {
  kind: "user";
  content: ContentBlock[];
}

export interface TranscriptAgentItem extends TranscriptItemBase {
  kind: "agent";
  itemId: string;
  text: string;
  streaming: boolean;
}

export interface TranscriptReasoningItem extends TranscriptItemBase {
  kind: "reasoning";
  itemId: string;
  text: string;
  streaming: boolean;
  durationMs: number | null;
}

export interface TranscriptToolItem extends TranscriptItemBase {
  kind: "tool";
  itemId: string;
  toolKind: ToolKind;
  title: string;
  input: unknown;
  locations: FileLocation[];
  status: ToolStatus;
  output: ToolOutput | null;
  parentItemId?: string | null;
  children?: TranscriptToolItem[];
}

export interface TranscriptFileItem extends TranscriptItemBase {
  kind: "file";
  itemId: string;
  path: string;
  change: FileChangeKind;
  unifiedDiff: string | null;
}

export interface TranscriptPlanItem extends TranscriptItemBase {
  kind: "plan";
  entries: PlanEntry[];
}

export interface PermissionResolution {
  optionId: string;
  byPolicy: boolean;
}

export interface TranscriptPermissionItem extends TranscriptItemBase {
  kind: "permission";
  requestId: string;
  itemId: string | null;
  title: string;
  detail: string | null;
  options: PermissionOption[];
  resolution: PermissionResolution | null;
}

export type PendingPermissionItem = TranscriptPermissionItem & {
  resolution: null;
};

export interface QuestionResolution {
  answers: QuestionAnswer[];
  dismissed: boolean;
  implicit?: boolean;
}

export interface TranscriptQuestionItem extends TranscriptItemBase {
  kind: "question";
  requestId: string;
  itemId: string | null;
  title: string | null;
  mode: QuestionReplyMode;
  questions: QuestionItem[];
  resolution: QuestionResolution | null;
}

export type PendingQuestionItem = TranscriptQuestionItem & {
  resolution: null;
};

export interface TranscriptErrorItem extends TranscriptItemBase {
  kind: "error";
  message: string;
  recoverable: boolean;
  raw: string | null;
}

export interface TranscriptNoticeItem extends TranscriptItemBase {
  kind: "notice";
  level: NoticeLevel;
  message: string;
}

export interface TranscriptTurnSeparatorItem extends TranscriptItemBase {
  kind: "turnSeparator";
  stopReason: StopReason;
  usage: TokenUsage | null;
  durationMs: number;
}

/** A persisted event already folded into the shape rendered by ConversationView. */
export type TranscriptItem =
  | TranscriptUserItem
  | TranscriptAgentItem
  | TranscriptReasoningItem
  | TranscriptToolItem
  | TranscriptFileItem
  | TranscriptPlanItem
  | TranscriptPermissionItem
  | TranscriptQuestionItem
  | TranscriptErrorItem
  | TranscriptNoticeItem
  | TranscriptTurnSeparatorItem;

export interface TranscriptTurn {
  id: string;
  startedAt: number;
  completedAt: number | null;
  stopReason: StopReason | null;
  usage: TokenUsage | null;
  durationMs: number | null;
}

export interface TranscriptSession {
  providerSessionId: string | null;
  models: ModelInfo[];
  modes: ModeInfo[];
  currentModel: string | null;
  currentMode: string | null;
}

export interface ContextWindowSnapshot {
  usedTokens: number;
  contextWindow: number;
  instructionsTokens: number | null;
  lastUsage: TokenUsage | null;
}

export interface SessionTokenTotals {
  totalInput: number;
  totalCached: number;
  totalOutput: number;
  totalReasoning: number;
}

export interface TaskContextSummary {
  contextWindow: ContextWindowSnapshot | null;
  totalInput: number;
  totalCached: number;
  totalOutput: number;
  totalReasoning: number;
}

export interface TranscriptState {
  taskId: string;
  items: TranscriptItem[];
  index: Record<string, number>;
  /** Maps raw provider tool `itemId` -> scoped `TranscriptToolItem.id` (for cross-turn subagent parenting). */
  toolByRawItemId: Record<string, string>;
  /** Maps scoped child tool `id` -> owning top-level parent tool `id`. */
  childToolParent: Record<string, string>;
  lastSeq: number;
  turns: TranscriptTurn[];
  /** Deduplicated trimmed user prompts in chronological order for Composer history navigation. */
  userPromptHistory: string[];
  availableCommands: SlashCommand[];
  latestPlan: PlanEntry[];
  pendingPermissions: PendingPermissionItem[];
  pendingQuestions: PendingQuestionItem[];
  session: TranscriptSession;
  contextWindow: ContextWindowSnapshot | null;
  tokenTotals: SessionTokenTotals;
  lastActivityText: string;
  loading: boolean;
  ready: boolean;
  error: string | null;
}

const EMPTY_ITEMS: TranscriptItem[] = [];
const EMPTY_PLAN: PlanEntry[] = [];
const EMPTY_COMMANDS: SlashCommand[] = [];
const EMPTY_TURNS: TranscriptTurn[] = [];
const EMPTY_PROMPT_HISTORY: string[] = [];
const EMPTY_PERMISSIONS: PendingPermissionItem[] = [];
const EMPTY_QUESTIONS: PendingQuestionItem[] = [];

const EMPTY_SESSION: TranscriptSession = {
  providerSessionId: null,
  models: [],
  modes: [],
  currentModel: null,
  currentMode: null,
};

const EMPTY_TOKEN_TOTALS: SessionTokenTotals = {
  totalInput: 0,
  totalCached: 0,
  totalOutput: 0,
  totalReasoning: 0,
};

const importedByItems = new WeakMap<readonly TranscriptItem[], boolean>();

function isImportNoticeMessage(message: string): boolean {
  // Matches persisted backend import notice format (protocol text, not UI label).
  return (
    message.startsWith("\u5df2\u4ece ") &&
    message.includes(" \u5bfc\u5165\u5386\u53f2\u4f1a\u8bdd")
  );
}

function isImportedTranscriptState(
  state: TranscriptState | undefined,
): boolean {
  if (!state || state.items.length === 0) return false;
  const cached = importedByItems.get(state.items);
  if (cached !== undefined) return cached;
  const found = state.items.some(
    (item) => item.kind === "notice" && isImportNoticeMessage(item.message),
  );
  importedByItems.set(state.items, found);
  return found;
}

function userPromptText(content: readonly ContentBlock[]): string {
  return content
    .flatMap((block) => ("text" in block ? [block.text.text] : []))
    .join("\n")
    .trim();
}

function collectUserPromptHistory(items: readonly TranscriptItem[]): string[] {
  const entries: string[] = [];
  for (const item of items) {
    if (item.kind !== "user") continue;
    const text = userPromptText(item.content);
    if (!text || entries[entries.length - 1] === text) continue;
    entries.push(text);
  }
  return entries;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function emptyState(taskId: string): TranscriptState {
  return {
    taskId,
    items: [],
    index: {},
    toolByRawItemId: {},
    childToolParent: {},
    lastSeq: 0,
    turns: [],
    userPromptHistory: [],
    availableCommands: [],
    latestPlan: [],
    pendingPermissions: [],
    pendingQuestions: [],
    session: EMPTY_SESSION,
    contextWindow: null,
    tokenTotals: EMPTY_TOKEN_TOTALS,
    lastActivityText: "",
    loading: false,
    ready: false,
    error: null,
  };
}

/** Creates the empty transcript snapshot for one task. */
export function createTranscriptState(taskId: string): TranscriptState {
  return emptyState(taskId);
}

interface FoldCow {
  items: boolean;
  index: boolean;
  toolByRawItemId: boolean;
  childToolParent: boolean;
  turns: boolean;
  userPromptHistory: boolean;
  imported: boolean;
}

function createFoldDraft(state: TranscriptState): {
  next: TranscriptState;
  cow: FoldCow;
} {
  return {
    next: { ...state },
    cow: {
      items: false,
      index: false,
      toolByRawItemId: false,
      childToolParent: false,
      turns: false,
      userPromptHistory: false,
      imported: isImportedTranscriptState(state),
    },
  };
}

function ownItems(state: TranscriptState, cow: FoldCow): TranscriptItem[] {
  if (!cow.items) {
    state.items = [...state.items];
    cow.items = true;
  }
  return state.items;
}

function ownIndex(
  state: TranscriptState,
  cow: FoldCow,
): Record<string, number> {
  if (!cow.index) {
    state.index = { ...state.index };
    cow.index = true;
  }
  return state.index;
}

function ownToolByRawItemId(
  state: TranscriptState,
  cow: FoldCow,
): Record<string, string> {
  if (!cow.toolByRawItemId) {
    state.toolByRawItemId = { ...state.toolByRawItemId };
    cow.toolByRawItemId = true;
  }
  return state.toolByRawItemId;
}

function ownChildToolParent(
  state: TranscriptState,
  cow: FoldCow,
): Record<string, string> {
  if (!cow.childToolParent) {
    state.childToolParent = { ...state.childToolParent };
    cow.childToolParent = true;
  }
  return state.childToolParent;
}

function ownTurns(state: TranscriptState, cow: FoldCow): TranscriptTurn[] {
  if (!cow.turns) {
    state.turns = [...state.turns];
    cow.turns = true;
  }
  return state.turns;
}

function ownPromptHistory(state: TranscriptState, cow: FoldCow): string[] {
  if (!cow.userPromptHistory) {
    state.userPromptHistory = [...state.userPromptHistory];
    cow.userPromptHistory = true;
  }
  return state.userPromptHistory;
}

function compactActivity(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= 160) return normalized;
  return `${normalized.slice(0, 157)}…`;
}

function contentText(content: ContentBlock[]): string {
  return content
    .map((block) => {
      if ("text" in block) return block.text.text;
      if ("fileRef" in block) return `@${block.fileRef.path}`;
      return t("transcript.imagePlaceholder");
    })
    .join(" ");
}

function lastTurnId(state: TranscriptState): string | null {
  return state.turns.at(-1)?.id ?? null;
}

function turnScopedItemId(
  prefix: "agent" | "reasoning" | "tool" | "file",
  turnId: string | null,
  itemId: string,
): string {
  return turnId ? `${prefix}:${turnId}:${itemId}` : `${prefix}:${itemId}`;
}

function appendOrReplace(
  state: TranscriptState,
  cow: FoldCow,
  key: string,
  item: TranscriptItem,
): boolean {
  const existing = state.index[key];
  const items = ownItems(state, cow);
  if (existing === undefined) {
    ownIndex(state, cow)[key] = items.length;
    items.push(item);
    return true;
  }
  const previous = items[existing];
  items[existing] = {
    ...item,
    firstSeq: previous.firstSeq ?? previous.seq,
  };
  return false;
}

function updateTurn(
  state: TranscriptState,
  cow: FoldCow,
  turn: TranscriptTurn,
): void {
  const turns = ownTurns(state, cow);
  const index = turns.findIndex((item) => item.id === turn.id);
  if (index === -1) turns.push(turn);
  else turns[index] = turn;
}

function toPending(
  item: TranscriptPermissionItem,
): PendingPermissionItem | null {
  return item.resolution === null ? (item as PendingPermissionItem) : null;
}

function toPendingQuestion(
  item: TranscriptQuestionItem,
): PendingQuestionItem | null {
  return item.resolution === null ? (item as PendingQuestionItem) : null;
}

function resolvePendingQuestionsByMode(
  state: TranscriptState,
  cow: FoldCow,
  mode: QuestionReplyMode,
  resolutionFactory: (item: TranscriptQuestionItem) => QuestionResolution,
): void {
  if (!state.pendingQuestions.some((q) => q.mode === mode)) return;
  for (let i = 0; i < state.items.length; i += 1) {
    const item = state.items[i];
    if (
      item.kind === "question" &&
      item.resolution === null &&
      item.mode === mode
    ) {
      ownItems(state, cow)[i] = {
        ...item,
        resolution: resolutionFactory(item),
      };
    }
  }
  state.pendingQuestions = state.pendingQuestions.filter(
    (q) => q.mode !== mode,
  );
}

function implicitPromptReplyAnswers(
  questions: readonly QuestionItem[],
  content: readonly ContentBlock[],
): QuestionAnswer[] {
  const plainText = content
    .flatMap((block) => ("text" in block ? [block.text.text.trim()] : []))
    .filter(Boolean)
    .join("\n");
  if (!plainText || questions.length === 0) return [];
  return [
    {
      questionId: questions[0].id,
      selectedOptionIds: [],
      selectedLabels: [],
      customText: plainText,
    },
  ];
}

function finalizeToolChildren(
  children: readonly TranscriptToolItem[] | undefined,
  settleToolsStatus: "failed" | "completed",
): TranscriptToolItem[] | undefined {
  if (!children || children.length === 0) return undefined;
  let changed = false;
  const next = children.map((child) => {
    if (child.status === "inProgress" || child.status === "pending") {
      changed = true;
      return { ...child, status: settleToolsStatus };
    }
    return child;
  });
  return changed ? next : undefined;
}

function finalizeStreaming(
  state: TranscriptState,
  cow: FoldCow,
  settleToolsStatus: "failed" | "completed",
): void {
  for (let i = 0; i < state.items.length; i += 1) {
    const item = state.items[i];
    if (
      (item.kind === "agent" || item.kind === "reasoning") &&
      item.streaming
    ) {
      ownItems(state, cow)[i] = { ...item, streaming: false };
    } else if (item.kind === "tool") {
      const nextChildren = finalizeToolChildren(
        item.children,
        settleToolsStatus,
      );
      const needsSelfSettle =
        item.status === "inProgress" || item.status === "pending";
      if (needsSelfSettle || nextChildren) {
        ownItems(state, cow)[i] = {
          ...item,
          status: needsSelfSettle ? settleToolsStatus : item.status,
          ...(nextChildren ? { children: nextChildren } : {}),
        };
      }
    }
  }
}

function resolveTopLevelParentToolId(
  state: TranscriptState,
  turnId: string | null,
  rawParentItemId: string,
): string | null {
  const candidates: string[] = [
    turnScopedItemId("tool", turnId, rawParentItemId),
  ];
  const mapped = state.toolByRawItemId[rawParentItemId];
  if (mapped && !candidates.includes(mapped)) {
    candidates.push(mapped);
  }
  for (const candidate of candidates) {
    const directIndex = state.index[candidate];
    if (
      directIndex !== undefined &&
      state.items[directIndex]?.kind === "tool"
    ) {
      return candidate;
    }
    const ancestor = state.childToolParent[candidate];
    if (ancestor) {
      const ancestorIndex = state.index[ancestor];
      if (
        ancestorIndex !== undefined &&
        state.items[ancestorIndex]?.kind === "tool"
      ) {
        return ancestor;
      }
    }
  }
  return null;
}

function foldEvent(
  state: TranscriptState,
  cow: FoldCow,
  envelope: TaskEventEnvelope,
): void {
  const event = envelope.event;
  const turnId = envelope.turnId ?? lastTurnId(state);
  const base = {
    seq: envelope.seq,
    ts: envelope.ts,
    turnId,
  };

  switch (event.type) {
    case "sessionStarted": {
      state.session = {
        providerSessionId: event.providerSessionId,
        models: event.models,
        modes: event.modes,
        currentModel: event.currentModel,
        currentMode: event.currentMode,
      };
      break;
    }
    case "turnStarted": {
      if (lastTurnId(state) && lastTurnId(state) !== event.turnId) {
        finalizeStreaming(state, cow, "completed");
      }
      // A subsequent user turn implicitly settles any still-pending PromptReply questionnaires.
      resolvePendingQuestionsByMode(state, cow, "promptReply", (q) => ({
        answers: implicitPromptReplyAnswers(q.questions, event.content),
        dismissed: false,
        implicit: true,
      }));
      const id = `user:${event.turnId}`;
      const inserted = appendOrReplace(state, cow, id, {
        ...base,
        id,
        kind: "user",
        content: event.content,
      });
      const promptText = userPromptText(event.content);
      if (inserted) {
        if (
          promptText &&
          state.userPromptHistory[state.userPromptHistory.length - 1] !==
            promptText
        ) {
          ownPromptHistory(state, cow).push(promptText);
        }
      } else {
        const rebuilt = collectUserPromptHistory(state.items);
        if (!sameStringList(state.userPromptHistory, rebuilt)) {
          state.userPromptHistory = rebuilt;
          cow.userPromptHistory = true;
        }
      }
      updateTurn(state, cow, {
        id: event.turnId,
        startedAt: envelope.ts,
        completedAt: null,
        stopReason: null,
        usage: null,
        durationMs: null,
      });
      state.lastActivityText = compactActivity(
        t("transcript.youPrefix", { text: contentText(event.content) }),
      );
      break;
    }
    case "turnCompleted": {
      finalizeStreaming(
        state,
        cow,
        event.stopReason === "error" || event.stopReason === "cancelled"
          ? "failed"
          : "completed",
      );
      // Only BlockingRpc questions end with a turn; PromptReply questions remain
      // pending across endTurn until the user submits or sends a text reply.
      resolvePendingQuestionsByMode(state, cow, "blockingRpc", () => ({
        answers: [],
        dismissed: true,
        implicit: true,
      }));
      const existing = state.turns.find((turn) => turn.id === event.turnId);
      updateTurn(state, cow, {
        id: event.turnId,
        startedAt: existing?.startedAt ?? envelope.ts,
        completedAt: envelope.ts,
        stopReason: event.stopReason,
        usage: event.usage,
        durationMs: event.durationMs,
      });
      const id = `separator:${event.turnId}`;
      appendOrReplace(state, cow, id, {
        ...base,
        id,
        turnId: event.turnId,
        kind: "turnSeparator",
        stopReason: event.stopReason,
        usage: event.usage,
        durationMs: event.durationMs,
      });
      if (event.usage) {
        state.tokenTotals = {
          totalInput: state.tokenTotals.totalInput + event.usage.input,
          totalCached:
            state.tokenTotals.totalCached + (event.usage.cached ?? 0),
          totalOutput: state.tokenTotals.totalOutput + event.usage.output,
          totalReasoning:
            state.tokenTotals.totalReasoning + (event.usage.reasoning ?? 0),
        };
        if (state.contextWindow) {
          state.contextWindow = {
            ...state.contextWindow,
            lastUsage: event.usage,
          };
        }
      }
      const turnLabel =
        event.stopReason === "cancelled"
          ? t("transcript.turnCancelled")
          : event.stopReason === "error"
            ? t("transcript.turnError")
            : t("transcript.turnCompleted");
      state.lastActivityText = compactActivity(
        `${turnLabel} · ${formatDuration(event.durationMs)}`,
      );
      break;
    }
    case "messageDelta": {
      const id = turnScopedItemId("agent", turnId, event.itemId);
      const existingIndex = state.index[id];
      const existing =
        existingIndex === undefined ? undefined : state.items[existingIndex];
      const text =
        existing?.kind === "agent" ? existing.text + event.text : event.text;
      const item: TranscriptAgentItem = {
        ...base,
        id,
        kind: "agent",
        itemId: event.itemId,
        text,
        streaming: true,
      };
      appendOrReplace(state, cow, id, item);
      state.lastActivityText = compactActivity(text.split("\n").at(-1) ?? text);
      break;
    }
    case "messageDone": {
      const id = turnScopedItemId("agent", turnId, event.itemId);
      const itemIndex = state.index[id];
      const item = itemIndex === undefined ? undefined : state.items[itemIndex];
      if (item?.kind === "agent") {
        ownItems(state, cow)[itemIndex] = {
          ...item,
          ...base,
          firstSeq: item.firstSeq ?? item.seq,
          streaming: false,
        };
      }
      break;
    }
    case "reasoningDelta": {
      const id = turnScopedItemId("reasoning", turnId, event.itemId);
      const existingIndex = state.index[id];
      const existing =
        existingIndex === undefined ? undefined : state.items[existingIndex];
      const text =
        existing?.kind === "reasoning"
          ? existing.text + event.text
          : event.text;
      const item: TranscriptReasoningItem = {
        ...base,
        id,
        kind: "reasoning",
        itemId: event.itemId,
        text,
        streaming: true,
        durationMs: null,
      };
      appendOrReplace(state, cow, id, item);
      state.lastActivityText = t("transcript.thinking");
      break;
    }
    case "reasoningDone": {
      const id = turnScopedItemId("reasoning", turnId, event.itemId);
      const itemIndex = state.index[id];
      const item = itemIndex === undefined ? undefined : state.items[itemIndex];
      if (item?.kind === "reasoning") {
        ownItems(state, cow)[itemIndex] = {
          ...item,
          ...base,
          firstSeq: item.firstSeq ?? item.seq,
          streaming: false,
          durationMs: event.durationMs,
        };
      }
      break;
    }
    case "toolCallStarted": {
      const id = turnScopedItemId("tool", turnId, event.itemId);
      const rawParentId = event.parentItemId?.trim() || null;
      const item: TranscriptToolItem = {
        ...base,
        id,
        kind: "tool",
        itemId: event.itemId,
        toolKind: event.kind,
        title: event.title,
        input: event.input,
        locations: event.locations,
        status: "pending",
        output: null,
        parentItemId: rawParentId,
        children: [],
      };
      if (state.toolByRawItemId[event.itemId] !== id) {
        ownToolByRawItemId(state, cow)[event.itemId] = id;
      }

      const parentScopedId = rawParentId
        ? resolveTopLevelParentToolId(state, turnId, rawParentId)
        : null;
      if (parentScopedId && parentScopedId !== id) {
        const parentIndex = state.index[parentScopedId];
        const parent =
          parentIndex === undefined ? undefined : state.items[parentIndex];
        if (parent?.kind === "tool") {
          const prevChildren = parent.children ?? [];
          const existingChildIdx = prevChildren.findIndex(
            (child) => child.id === id,
          );
          const nextChildren = [...prevChildren];
          if (existingChildIdx === -1) {
            nextChildren.push(item);
          } else {
            const prevChild = prevChildren[existingChildIdx];
            nextChildren[existingChildIdx] = {
              ...item,
              firstSeq: prevChild.firstSeq ?? prevChild.seq,
            };
          }
          ownItems(state, cow)[parentIndex] = {
            ...parent,
            seq: base.seq,
            firstSeq: parent.firstSeq ?? parent.seq,
            status: parent.status === "pending" ? "inProgress" : parent.status,
            children: nextChildren,
          };
          if (state.childToolParent[id] !== parentScopedId) {
            ownChildToolParent(state, cow)[id] = parentScopedId;
          }
          state.lastActivityText = compactActivity(event.title);
          break;
        }
      }

      const existingIdx = state.index[id];
      const existing =
        existingIdx === undefined ? undefined : state.items[existingIdx];
      if (existing?.kind === "tool" && existing.children?.length) {
        item.children = existing.children;
      }
      appendOrReplace(state, cow, id, item);
      state.lastActivityText = compactActivity(event.title);
      break;
    }
    case "toolCallUpdated": {
      const id = turnScopedItemId("tool", turnId, event.itemId);
      const itemIndex = state.index[id];
      const item = itemIndex === undefined ? undefined : state.items[itemIndex];
      if (item?.kind === "tool") {
        const updated: TranscriptToolItem = {
          ...item,
          seq: base.seq,
          firstSeq: item.firstSeq ?? item.seq,
          status:
            (item.status === "failed" || item.status === "completed") &&
            (event.status === "inProgress" || event.status === "pending")
              ? item.status
              : event.status,
          title: event.title ?? item.title,
          output: event.output ?? item.output,
          locations: event.locations ?? item.locations,
        };
        ownItems(state, cow)[itemIndex] = updated;
        state.lastActivityText = compactActivity(
          event.title ?? toolActivity(updated),
        );
        break;
      }

      const targetChildId =
        state.childToolParent[id] !== undefined
          ? id
          : (state.toolByRawItemId[event.itemId] ?? id);
      const parentScopedId = state.childToolParent[targetChildId];
      if (parentScopedId) {
        const parentIndex = state.index[parentScopedId];
        const parent =
          parentIndex === undefined ? undefined : state.items[parentIndex];
        if (parent?.kind === "tool" && parent.children) {
          const childIndex = parent.children.findIndex(
            (child) => child.id === targetChildId,
          );
          if (childIndex >= 0) {
            const child = parent.children[childIndex];
            const updatedChild: TranscriptToolItem = {
              ...child,
              seq: base.seq,
              firstSeq: child.firstSeq ?? child.seq,
              status:
                (child.status === "failed" || child.status === "completed") &&
                (event.status === "inProgress" || event.status === "pending")
                  ? child.status
                  : event.status,
              title: event.title ?? child.title,
              output: event.output ?? child.output,
              locations: event.locations ?? child.locations,
            };
            const nextChildren = [...parent.children];
            nextChildren[childIndex] = updatedChild;
            ownItems(state, cow)[parentIndex] = {
              ...parent,
              seq: base.seq,
              firstSeq: parent.firstSeq ?? parent.seq,
              children: nextChildren,
            };
            state.lastActivityText = compactActivity(
              event.title ?? toolActivity(updatedChild),
            );
          }
        }
      } else {
        // Cross-turn top-level update fallback (e.g., background subagent finishing in a later turn).
        const fallbackId = state.toolByRawItemId[event.itemId];
        const fallbackIdx =
          fallbackId === undefined ? undefined : state.index[fallbackId];
        const fallbackItem =
          fallbackIdx === undefined ? undefined : state.items[fallbackIdx];
        if (fallbackItem?.kind === "tool" && fallbackIdx !== undefined) {
          const updated: TranscriptToolItem = {
            ...fallbackItem,
            seq: base.seq,
            firstSeq: fallbackItem.firstSeq ?? fallbackItem.seq,
            status:
              (fallbackItem.status === "failed" ||
                fallbackItem.status === "completed") &&
              (event.status === "inProgress" || event.status === "pending")
                ? fallbackItem.status
                : event.status,
            title: event.title ?? fallbackItem.title,
            output: event.output ?? fallbackItem.output,
            locations: event.locations ?? fallbackItem.locations,
          };
          ownItems(state, cow)[fallbackIdx] = updated;
          state.lastActivityText = compactActivity(
            event.title ?? toolActivity(updated),
          );
        }
      }
      break;
    }
    case "fileChanged": {
      const id = turnScopedItemId("file", turnId, event.itemId);
      const item: TranscriptFileItem = {
        ...base,
        id,
        kind: "file",
        itemId: event.itemId,
        path: event.path,
        change: event.change,
        unifiedDiff: event.unifiedDiff,
      };
      appendOrReplace(state, cow, id, item);
      state.lastActivityText = compactActivity(
        t("transcript.fileChanged", { path: event.path }),
      );
      break;
    }
    case "planUpdated": {
      const planTurnId = turnId ?? "global";
      const id = `plan:${planTurnId}`;
      const item: TranscriptPlanItem = {
        ...base,
        id,
        kind: "plan",
        entries: event.entries,
      };
      appendOrReplace(state, cow, id, item);
      state.latestPlan = event.entries;
      const active = event.entries.find(
        (entry) => entry.status === "inProgress",
      );
      state.lastActivityText = compactActivity(
        active?.content ?? t("transcript.planUpdated"),
      );
      break;
    }
    case "permissionRequested": {
      const id = `permission:${event.requestId}`;
      const item: TranscriptPermissionItem = {
        ...base,
        id,
        kind: "permission",
        requestId: event.requestId,
        itemId: event.itemId,
        title: event.title,
        detail: event.detail,
        options: event.options,
        resolution: null,
      };
      appendOrReplace(state, cow, id, item);
      const pending = toPending(item);
      state.pendingPermissions = [
        ...state.pendingPermissions.filter(
          (permission) => permission.requestId !== event.requestId,
        ),
        ...(pending ? [pending] : []),
      ];
      state.lastActivityText = compactActivity(
        t("transcript.awaitingApproval", { title: event.title }),
      );
      break;
    }
    case "permissionResolved": {
      const id = `permission:${event.requestId}`;
      const itemIndex = state.index[id];
      const item = itemIndex === undefined ? undefined : state.items[itemIndex];
      if (item?.kind === "permission") {
        ownItems(state, cow)[itemIndex] = {
          ...item,
          ...base,
          firstSeq: item.firstSeq ?? item.seq,
          resolution: {
            optionId: event.optionId,
            byPolicy: event.byPolicy,
          },
        };
      }
      if (
        state.pendingPermissions.some(
          (permission) => permission.requestId === event.requestId,
        )
      ) {
        state.pendingPermissions = state.pendingPermissions.filter(
          (permission) => permission.requestId !== event.requestId,
        );
      }
      state.lastActivityText = event.byPolicy
        ? t("transcript.autoAllowed")
        : t("transcript.approvalResolved");
      break;
    }
    case "questionRequested": {
      const id = `question:${event.requestId}`;
      const item: TranscriptQuestionItem = {
        ...base,
        id,
        kind: "question",
        requestId: event.requestId,
        itemId: event.itemId,
        title: event.title ?? null,
        mode: event.mode,
        questions: event.questions,
        resolution: null,
      };
      const supersededRequestIds = new Set<string>();
      if (
        event.mode === "blockingRpc" &&
        event.itemId &&
        state.index[id] === undefined
      ) {
        const supersededIndex = state.items.findIndex(
          (existing) =>
            existing.kind === "question" &&
            existing.mode === "promptReply" &&
            existing.itemId === event.itemId &&
            existing.resolution === null &&
            existing.requestId !== event.requestId,
        );
        if (supersededIndex >= 0) {
          const previous = state.items[supersededIndex];
          if (previous.kind === "question") {
            supersededRequestIds.add(previous.requestId);
            const index = ownIndex(state, cow);
            delete index[previous.id];
            index[id] = supersededIndex;
            ownItems(state, cow)[supersededIndex] = {
              ...item,
              firstSeq: previous.firstSeq ?? previous.seq,
            };
          } else {
            appendOrReplace(state, cow, id, item);
          }
        } else {
          appendOrReplace(state, cow, id, item);
        }
      } else {
        appendOrReplace(state, cow, id, item);
      }
      const pending = toPendingQuestion(item);
      state.pendingQuestions = [
        ...state.pendingQuestions.filter(
          (question) =>
            question.requestId !== event.requestId &&
            !supersededRequestIds.has(question.requestId),
        ),
        ...(pending ? [pending] : []),
      ];
      const summary =
        event.title?.trim() ||
        event.questions[0]?.prompt?.trim() ||
        t("transcript.questionDefaultTitle");
      state.lastActivityText = compactActivity(
        t("transcript.awaitingQuestion", { title: summary }),
      );
      break;
    }
    case "questionResolved": {
      const id = `question:${event.requestId}`;
      const itemIndex = state.index[id];
      const item = itemIndex === undefined ? undefined : state.items[itemIndex];
      if (item?.kind === "question") {
        ownItems(state, cow)[itemIndex] = {
          ...item,
          ...base,
          firstSeq: item.firstSeq ?? item.seq,
          resolution: {
            answers: event.answers,
            dismissed: event.dismissed,
          },
        };
      }
      if (
        state.pendingQuestions.some(
          (question) => question.requestId === event.requestId,
        )
      ) {
        state.pendingQuestions = state.pendingQuestions.filter(
          (question) => question.requestId !== event.requestId,
        );
      }
      state.lastActivityText = event.dismissed
        ? t("transcript.questionDismissed")
        : t("transcript.questionAnswered");
      break;
    }
    case "modelChanged": {
      if (state.session.currentModel !== event.model) {
        state.session = {
          ...state.session,
          currentModel: event.model,
        };
      }
      break;
    }
    case "modeChanged": {
      if (state.session.currentMode !== event.mode) {
        state.session = {
          ...state.session,
          currentMode: event.mode,
        };
      }
      break;
    }
    case "commandsAvailable": {
      state.availableCommands = event.commands;
      break;
    }
    case "titleSuggested": {
      break;
    }
    case "usageUpdated": {
      break;
    }
    case "contextUpdated": {
      state.contextWindow = {
        usedTokens: event.usedTokens,
        contextWindow: event.contextWindow,
        instructionsTokens: event.instructionsTokens ?? null,
        lastUsage: event.lastUsage ?? state.contextWindow?.lastUsage ?? null,
      };
      break;
    }
    case "error": {
      finalizeStreaming(state, cow, "failed");
      resolvePendingQuestionsByMode(state, cow, "blockingRpc", () => ({
        answers: [],
        dismissed: true,
        implicit: true,
      }));
      const id = `error:${envelope.seq}`;
      appendOrReplace(state, cow, id, {
        ...base,
        id,
        kind: "error",
        message: event.message,
        recoverable: event.recoverable,
        raw: event.raw,
      });
      state.lastActivityText = compactActivity(event.message);
      break;
    }
    case "turnSteered": {
      const id = `steer:${envelope.seq}`;
      const message = t("composer.task.steerAccepted", { text: event.text });
      appendOrReplace(state, cow, id, {
        ...base,
        id,
        kind: "notice",
        level: "info",
        message,
      });
      state.lastActivityText = compactActivity(message);
      break;
    }
    case "notice": {
      if (!cow.imported && isImportNoticeMessage(event.message)) {
        cow.imported = true;
      }
      const id = `notice:${envelope.seq}`;
      appendOrReplace(state, cow, id, {
        ...base,
        id,
        kind: "notice",
        level: event.level,
        message: event.message,
      });
      state.lastActivityText = compactActivity(event.message);
      break;
    }
  }

  state.lastSeq = envelope.seq;
}

function formatDuration(durationMs: number): string {
  return durationMs < 1000
    ? `${durationMs}ms`
    : `${(durationMs / 1000).toFixed(1)}s`;
}

function toolActivity(item: TranscriptToolItem): string {
  switch (item.status) {
    case "pending":
      return t("transcript.tool.pending", { title: item.title });
    case "inProgress":
      return t("transcript.tool.inProgress", { title: item.title });
    case "completed":
      return t("transcript.tool.completed", { title: item.title });
    case "failed":
      return t("transcript.tool.failed", { title: item.title });
  }
}

/**
 * Pure event fold. Duplicate and stale envelopes are ignored. A future
 * envelope is ignored until the missing sequence has been backfilled.
 */
export function reduce(
  state: TranscriptState,
  envelope: TaskEventEnvelope,
): TranscriptState {
  if (envelope.taskId !== state.taskId) return state;
  if (envelope.seq !== state.lastSeq + 1) return state;
  const { next, cow } = createFoldDraft(state);
  foldEvent(next, cow, envelope);
  if (cow.items && next.items.length > 0) {
    importedByItems.set(next.items, cow.imported);
  }
  return next;
}

/**
 * Sorts a page, drops duplicates, and applies only the contiguous suffix.
 * The store calls this after every `taskEvents` page.
 */
export function applySequentialEvents(
  state: TranscriptState,
  envelopes: readonly TaskEventEnvelope[],
): TranscriptState {
  const ordered = [...envelopes]
    .filter((envelope) => envelope.taskId === state.taskId)
    .sort((left, right) => left.seq - right.seq);
  const { next, cow } = createFoldDraft(state);
  let changed = false;

  for (const envelope of ordered) {
    if (envelope.seq <= next.lastSeq) continue;
    if (envelope.seq !== next.lastSeq + 1) break;
    foldEvent(next, cow, envelope);
    changed = true;
  }

  if (!changed) return state;
  if (cow.items && next.items.length > 0) {
    importedByItems.set(next.items, cow.imported);
  }
  return next;
}

/** Returns true when an envelope leaves a hole after the current state. */
export function hasSequenceGap(
  state: TranscriptState,
  envelope: TaskEventEnvelope,
): boolean {
  return envelope.taskId === state.taskId && envelope.seq > state.lastSeq + 1;
}

/** Finds the first missing sequence (the next expected value). */
export function nextExpectedSeq(state: TranscriptState): number {
  return state.lastSeq + 1;
}

const PAGE_SIZE = 1000;

interface TranscriptStore {
  tasks: Record<string, TranscriptState>;
  ensureTask: (taskId: string, expectedLastSeq?: number) => void;
  retry: (taskId: string) => void;
  resetTask: (taskId: string) => Promise<void>;
}

const inflight = new Map<string, Promise<void>>();
const offscreenReloads = new Set<string>();
const queuedCatchUp = new Set<string>();
const generations = new Map<string, number>();
const statusReconcileTimers = new Map<string, ReturnType<typeof setTimeout>>();
let connected = false;

/**
 * Self-healing fallback: if a task receives `turnCompleted` on the event stream
 * while `useTasksStore` somehow missed `TaskUpdated` and still reports an active
 * running state after a brief grace window, re-fetch the authoritative task row.
 */
function scheduleStatusReconcile(taskId: string): void {
  if (statusReconcileTimers.has(taskId)) return;
  const timer = setTimeout(() => {
    statusReconcileTimers.delete(taskId);
    const task = useTasksStore
      .getState()
      .tasks.find((item) => item.id === taskId);
    if (
      !task ||
      (task.status !== "running" &&
        task.status !== "starting" &&
        task.status !== "awaitingApproval")
    ) {
      return;
    }
    void api
      .taskGet(taskId)
      .then((fresh) => {
        if (fresh) {
          useTasksStore.getState().upsert(fresh);
        }
      })
      .catch(() => undefined);
  }, 400);
  statusReconcileTimers.set(taskId, timer);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function loadTask(
  taskId: string,
  set: (updater: (state: TranscriptStore) => Partial<TranscriptStore>) => void,
  get: () => TranscriptStore,
  initial: boolean,
): Promise<void> {
  const existing = inflight.get(taskId);
  if (existing) {
    queuedCatchUp.add(taskId);
    return existing;
  }

  const generation = generations.get(taskId);
  const currentLoad = () => generations.get(taskId) === generation;
  const operation = (async () => {
    const before = get().tasks[taskId] ?? emptyState(taskId);
    set((store) => ({
      tasks: {
        ...store.tasks,
        [taskId]: {
          ...(store.tasks[taskId] ?? before),
          loading: initial && before.items.length === 0,
          ready: false,
          error: null,
        },
      },
    }));

    try {
      // Accumulate all pages offscreen before committing so long multi-page histories
      // never expose a partial Page 1 snapshot to ConversationView scroll restoration.
      let accumulated = get().tasks[taskId] ?? before;
      while (true) {
        const cursor = accumulated.lastSeq;
        const page = await api.taskEvents(taskId, cursor, PAGE_SIZE);
        if (!currentLoad()) return;
        const latest = get().tasks[taskId];
        if (latest && latest.lastSeq > accumulated.lastSeq) {
          accumulated = latest;
        }
        if (page.length === 0) break;

        const applied = applySequentialEvents(accumulated, page);
        accumulated = applied;
        if (applied.lastSeq === cursor) break;
        if (page.length < PAGE_SIZE) break;
      }

      if (!currentLoad()) return;
      set((store) => {
        const current = store.tasks[taskId];
        if (!current) return {};
        const merged =
          current.lastSeq > accumulated.lastSeq ? current : accumulated;
        return {
          tasks: {
            ...store.tasks,
            [taskId]: {
              ...merged,
              loading: false,
              ready: true,
              error: null,
            },
          },
        };
      });
    } catch (error) {
      if (!currentLoad()) return;
      set((store) => {
        const current = store.tasks[taskId] ?? emptyState(taskId);
        return {
          tasks: {
            ...store.tasks,
            [taskId]: {
              ...current,
              loading: false,
              ready: false,
              error: errorMessage(error),
            },
          },
        };
      });
    } finally {
      if (currentLoad()) inflight.delete(taskId);
      if (currentLoad() && queuedCatchUp.delete(taskId)) {
        const state = get().tasks[taskId];
        if (state && !state.error) {
          void loadTask(taskId, set, get, false);
        }
      }
    }
  })();

  inflight.set(taskId, operation);
  return operation;
}

function reloadTaskOffscreen(
  taskId: string,
  set: (updater: (state: TranscriptStore) => Partial<TranscriptStore>) => void,
  get: () => TranscriptStore,
  generation: number,
): Promise<void> {
  const currentLoad = () => generations.get(taskId) === generation;
  offscreenReloads.add(taskId);
  const operation = (async () => {
    try {
      let rebuilt = emptyState(taskId);
      while (true) {
        const cursor = rebuilt.lastSeq;
        const page = await api.taskEvents(taskId, cursor, PAGE_SIZE);
        if (!currentLoad()) return;
        if (page.length === 0) break;

        rebuilt = applySequentialEvents(rebuilt, page);
        if (rebuilt.lastSeq === cursor) break;
        if (page.length < PAGE_SIZE) break;
      }

      if (!currentLoad()) return;
      offscreenReloads.delete(taskId);
      set((store) => ({
        tasks: {
          ...store.tasks,
          [taskId]: {
            ...rebuilt,
            loading: false,
            ready: true,
            error: null,
          },
        },
      }));
    } catch (error) {
      if (!currentLoad()) return;
      offscreenReloads.delete(taskId);
      set((store) => {
        const current = store.tasks[taskId] ?? emptyState(taskId);
        return {
          tasks: {
            ...store.tasks,
            [taskId]: {
              ...current,
              loading: false,
              ready: current.items.length > 0 ? current.ready : false,
              error: errorMessage(error),
            },
          },
        };
      });
    } finally {
      if (currentLoad()) {
        offscreenReloads.delete(taskId);
        inflight.delete(taskId);
      }
      if (currentLoad() && queuedCatchUp.delete(taskId)) {
        const state = get().tasks[taskId];
        if (state && !state.error) {
          void loadTask(taskId, set, get, false);
        }
      }
    }
  })();

  inflight.set(taskId, operation);
  return operation;
}

function connect(): void {
  if (connected) return;
  connected = true;
  api.onTaskEvent((envelope) => {
    if (offscreenReloads.has(envelope.taskId)) {
      queuedCatchUp.add(envelope.taskId);
      return;
    }
    const { tasks, ensureTask } = useTranscriptStore.getState();
    const current = tasks[envelope.taskId];
    if (!current) return;

    if (envelope.seq <= current.lastSeq) return;
    if (envelope.seq === current.lastSeq + 1) {
      const next = reduce(current, envelope);
      useTranscriptStore.setState((store) => ({
        tasks: {
          ...store.tasks,
          [envelope.taskId]: {
            ...next,
            loading: false,
            ready: true,
            error: null,
          },
        },
      }));
      if (envelope.event.type === "turnCompleted") {
        scheduleStatusReconcile(envelope.taskId);
      }
      return;
    }

    queuedCatchUp.add(envelope.taskId);
    ensureTask(envelope.taskId);
    void loadTask(
      envelope.taskId,
      useTranscriptStore.setState,
      useTranscriptStore.getState,
      false,
    );
  });
}

/** Per-task transcript cache and IPC catch-up coordinator. */
export const useTranscriptStore = create<TranscriptStore>((set, get) => ({
  tasks: {},
  ensureTask: (taskId, expectedLastSeq) => {
    connect();
    const current = get().tasks[taskId];
    if (!current) {
      set((store) => ({
        tasks: {
          ...store.tasks,
          [taskId]: emptyState(taskId),
        },
      }));
    }
    const state = get().tasks[taskId];
    if (!state) return;
    const stale =
      expectedLastSeq !== undefined && state.lastSeq < expectedLastSeq;
    if (state.loading || (state.ready && !stale) || state.error) return;
    void loadTask(taskId, set, get, state.items.length === 0);
  },
  retry: (taskId) => {
    connect();
    set((store) => {
      const current = store.tasks[taskId] ?? emptyState(taskId);
      return {
        tasks: {
          ...store.tasks,
          [taskId]: { ...current, error: null },
        },
      };
    });
    void loadTask(taskId, set, get, get().tasks[taskId]?.items.length === 0);
  },
  resetTask: (taskId) => {
    connect();
    const generation = (generations.get(taskId) ?? 0) + 1;
    generations.set(taskId, generation);
    inflight.delete(taskId);
    offscreenReloads.delete(taskId);
    queuedCatchUp.delete(taskId);
    const existing = get().tasks[taskId];
    if (existing && existing.items.length > 0) {
      return reloadTaskOffscreen(taskId, set, get, generation);
    }
    set(({ tasks }) => ({ tasks: { ...tasks, [taskId]: emptyState(taskId) } }));
    return loadTask(taskId, set, get, true);
  },
}));

function useEnsureTranscript(
  taskId: string | null | undefined,
  expectedLastSeq?: number,
): void {
  useEffect(() => {
    if (taskId) {
      useTranscriptStore.getState().ensureTask(taskId, expectedLastSeq);
    }
  }, [taskId, expectedLastSeq]);
}

/** Full transcript snapshot for advanced consumers. */
export function useTranscript(
  taskId: string | null | undefined,
  expectedLastSeq?: number,
): TranscriptState | undefined {
  useEnsureTranscript(taskId, expectedLastSeq);
  return useTranscriptStore((store) =>
    taskId ? store.tasks[taskId] : undefined,
  );
}

/** Provider session metadata (models/modes) without subscribing to streaming items. */
export function useTranscriptSession(
  taskId: string | null | undefined,
  expectedLastSeq?: number,
): TranscriptSession | undefined {
  useEnsureTranscript(taskId, expectedLastSeq);
  return useTranscriptStore((store) =>
    taskId ? store.tasks[taskId]?.session : undefined,
  );
}

/** Whether the task transcript contains a persisted external-session import notice. */
export function useIsImportedTranscript(
  taskId: string | null | undefined,
): boolean {
  useEnsureTranscript(taskId);
  return useTranscriptStore((store) =>
    isImportedTranscriptState(taskId ? store.tasks[taskId] : undefined),
  );
}

/** Deduplicated chronological user prompt texts for composer ArrowUp/Down history. */
export function useUserPromptHistory(
  taskId: string | null | undefined,
): string[] {
  useEnsureTranscript(taskId);
  return useTranscriptStore((store) =>
    taskId
      ? (store.tasks[taskId]?.userPromptHistory ?? EMPTY_PROMPT_HISTORY)
      : EMPTY_PROMPT_HISTORY,
  );
}

/** Folded transcript items in display order. */
export function useTranscriptItems(
  taskId: string | null | undefined,
): TranscriptItem[] {
  useEnsureTranscript(taskId);
  return useTranscriptStore((store) =>
    taskId ? (store.tasks[taskId]?.items ?? EMPTY_ITEMS) : EMPTY_ITEMS,
  );
}

/** Latest agent slash-command catalog. */
export function useAvailableCommands(
  taskId: string | null | undefined,
): SlashCommand[] {
  useEnsureTranscript(taskId);
  return useTranscriptStore((store) =>
    taskId
      ? (store.tasks[taskId]?.availableCommands ?? EMPTY_COMMANDS)
      : EMPTY_COMMANDS,
  );
}

/** Latest plan update; consumers must treat the returned array as read-only. */
export function useLatestPlan(taskId: string | null | undefined): PlanEntry[] {
  useEnsureTranscript(taskId);
  return useTranscriptStore((store) =>
    taskId ? (store.tasks[taskId]?.latestPlan ?? EMPTY_PLAN) : EMPTY_PLAN,
  );
}

/** Turn summaries used by the board and review views. */
export function useTurns(taskId: string | null | undefined): TranscriptTurn[] {
  useEnsureTranscript(taskId);
  return useTranscriptStore((store) =>
    taskId ? (store.tasks[taskId]?.turns ?? EMPTY_TURNS) : EMPTY_TURNS,
  );
}

/** Unresolved permission items, in request order. */
export function usePendingPermissions(
  taskId: string | null | undefined,
): PendingPermissionItem[] {
  useEnsureTranscript(taskId);
  return useTranscriptStore((store) =>
    taskId
      ? (store.tasks[taskId]?.pendingPermissions ?? EMPTY_PERMISSIONS)
      : EMPTY_PERMISSIONS,
  );
}

/** Unresolved interactive questionnaire items, in request order. */
export function usePendingQuestions(
  taskId: string | null | undefined,
): PendingQuestionItem[] {
  useEnsureTranscript(taskId);
  return useTranscriptStore((store) =>
    taskId
      ? (store.tasks[taskId]?.pendingQuestions ?? EMPTY_QUESTIONS)
      : EMPTY_QUESTIONS,
  );
}

/** One-line latest progress text for the board and task overlays. */
export function useLastActivityText(taskId: string | null | undefined): string {
  useEnsureTranscript(taskId);
  return useTranscriptStore((store) =>
    taskId ? (store.tasks[taskId]?.lastActivityText ?? "") : "",
  );
}

/** Current model reported by the provider session, falling back to the task. */
export function useCurrentModel(
  taskId: string | null | undefined,
): string | null {
  useEnsureTranscript(taskId);
  return useTranscriptStore(
    (store) => store.tasks[taskId ?? ""]?.session.currentModel ?? null,
  );
}

/** Current provider mode reported by the provider session. */
export function useCurrentMode(
  taskId: string | null | undefined,
): string | null {
  useEnsureTranscript(taskId);
  return useTranscriptStore(
    (store) => store.tasks[taskId ?? ""]?.session.currentMode ?? null,
  );
}

/** Latest context window occupancy snapshot and cumulative session token stats. */
export function useTaskContext(
  taskId: string | null | undefined,
): TaskContextSummary {
  useEnsureTranscript(taskId);
  const contextWindow = useTranscriptStore(
    (store) => store.tasks[taskId ?? ""]?.contextWindow ?? null,
  );
  const tokenTotals = useTranscriptStore(
    (store) => store.tasks[taskId ?? ""]?.tokenTotals ?? EMPTY_TOKEN_TOTALS,
  );
  return useMemo(
    () => ({
      contextWindow,
      totalInput: tokenTotals.totalInput,
      totalCached: tokenTotals.totalCached,
      totalOutput: tokenTotals.totalOutput,
      totalReasoning: tokenTotals.totalReasoning,
    }),
    [contextWindow, tokenTotals],
  );
}
