import type {
  PendingQuestion,
  QuestionAnswer,
  TaskEventEnvelope,
} from "@braid/protocol-ts";
import { create } from "zustand";
import { toast } from "../components/ui";
import { t } from "../i18n";
import { api } from "../lib/ipc";
import { useTasksStore } from "./tasks";

export interface QuestionTaskMeta {
  title?: string;
  provider?: string;
}

/** Builds a unique composite key for one pending questionnaire request. */
export function questionKey(taskId: string, requestId: string): string {
  return `${taskId}:${requestId}`;
}

/** Sorts pending questionnaires oldest-first to match QuestionBroker ordering. */
export function sortPendingQuestions(
  items: readonly PendingQuestion[],
): PendingQuestion[] {
  return [...items].sort((left, right) => {
    if (left.requestedAt !== right.requestedAt) {
      return left.requestedAt - right.requestedAt;
    }
    if (left.taskId !== right.taskId) {
      return left.taskId.localeCompare(right.taskId);
    }
    return left.requestId.localeCompare(right.requestId);
  });
}

/** Pure incremental reducer for global pending questionnaires from a task event. */
export function applyQuestionEvent(
  pending: readonly PendingQuestion[],
  envelope: TaskEventEnvelope,
  taskMeta?: QuestionTaskMeta,
): { pending: PendingQuestion[]; resolvedKeys: string[] } {
  const { event, taskId, ts } = envelope;

  if (event.type === "questionRequested") {
    const key = questionKey(taskId, event.requestId);
    const existing = pending.find(
      (item) => questionKey(item.taskId, item.requestId) === key,
    );
    const nextItem: PendingQuestion = {
      taskId,
      taskTitle: taskMeta?.title || existing?.taskTitle || taskId,
      provider: taskMeta?.provider || existing?.provider || "mock",
      requestId: event.requestId,
      itemId: event.itemId,
      title: event.title ?? null,
      mode: event.mode,
      questions: event.questions,
      requestedAt: existing?.requestedAt ?? ts,
    };
    const supersededKeys: string[] = [];
    const remaining = pending.filter((item) => {
      const itemKey = questionKey(item.taskId, item.requestId);
      if (itemKey === key) return false;
      if (
        event.mode === "blockingRpc" &&
        event.itemId &&
        item.taskId === taskId &&
        item.mode === "promptReply" &&
        item.itemId === event.itemId
      ) {
        supersededKeys.push(itemKey);
        return false;
      }
      return true;
    });
    const nextList = sortPendingQuestions([...remaining, nextItem]);
    return { pending: nextList, resolvedKeys: supersededKeys };
  }

  if (event.type === "questionResolved") {
    const key = questionKey(taskId, event.requestId);
    const nextList = pending.filter(
      (item) => questionKey(item.taskId, item.requestId) !== key,
    );
    return {
      pending: nextList.length === pending.length ? [...pending] : nextList,
      resolvedKeys: [key],
    };
  }

  if (event.type === "turnStarted") {
    const removedKeys: string[] = [];
    const remaining: PendingQuestion[] = [];
    for (const item of pending) {
      if (item.taskId === taskId && item.mode === "promptReply") {
        removedKeys.push(questionKey(item.taskId, item.requestId));
      } else {
        remaining.push(item);
      }
    }
    return {
      pending: removedKeys.length > 0 ? remaining : [...pending],
      resolvedKeys: removedKeys,
    };
  }

  if (event.type === "turnCompleted" || event.type === "error") {
    const removedKeys: string[] = [];
    const remaining: PendingQuestion[] = [];
    for (const item of pending) {
      if (item.taskId === taskId && item.mode === "blockingRpc") {
        removedKeys.push(questionKey(item.taskId, item.requestId));
      } else {
        remaining.push(item);
      }
    }
    return {
      pending: removedKeys.length > 0 ? remaining : [...pending],
      resolvedKeys: removedKeys,
    };
  }

  return { pending: [...pending], resolvedKeys: [] };
}

interface QuestionsState {
  pending: PendingQuestion[];
  ready: boolean;
  submitting: Record<string, boolean>;
  load: () => Promise<void>;
  connect: () => () => void;
  applyEvent: (envelope: TaskEventEnvelope) => void;
  respond: (
    taskId: string,
    requestId: string,
    answers: QuestionAnswer[],
    dismissed?: boolean,
  ) => Promise<void>;
  reset: () => void;
}

let connectionEpoch = 0;
let connectionRefs = 0;
let disconnectActive: (() => void) | null = null;

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message;
  }
  return String(error);
}

function errorCode(error: unknown): string | null {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return null;
}

function lookupTaskMeta(taskId: string): QuestionTaskMeta | undefined {
  const task = useTasksStore
    .getState()
    .tasks.find((item) => item.id === taskId);
  if (!task) return undefined;
  return { title: task.title, provider: task.provider };
}

/** Global pending interactive questionnaires maintained from IPC snapshots and task events. */
export const useQuestionsStore = create<QuestionsState>((set, get) => ({
  pending: [],
  ready: false,
  submitting: {},

  load: async () => {
    const epoch = connectionEpoch;
    try {
      const loaded = await api.questionListPending();
      if (epoch !== connectionEpoch) return;
      const hydrated = loaded.map((item) => {
        const meta = lookupTaskMeta(item.taskId);
        return {
          ...item,
          taskTitle: meta?.title || item.taskTitle,
          provider: meta?.provider || item.provider,
        };
      });
      set({
        pending: sortPendingQuestions(hydrated),
        ready: true,
      });
    } catch {
      if (epoch === connectionEpoch) {
        set({ ready: true });
      }
    }
  },

  applyEvent: (envelope) => {
    const meta = lookupTaskMeta(envelope.taskId);
    const { pending, resolvedKeys } = applyQuestionEvent(
      get().pending,
      envelope,
      meta,
    );
    set((state) => {
      let nextSubmitting = state.submitting;
      if (resolvedKeys.length > 0) {
        let changed = false;
        const copy = { ...state.submitting };
        for (const key of resolvedKeys) {
          if (key in copy) {
            delete copy[key];
            changed = true;
          }
        }
        if (changed) nextSubmitting = copy;
      }
      return { pending, submitting: nextSubmitting };
    });
  },

  respond: async (taskId, requestId, answers, dismissed = false) => {
    const key = questionKey(taskId, requestId);
    if (get().submitting[key]) return;
    set((state) => ({
      submitting: { ...state.submitting, [key]: true },
    }));
    try {
      await api.questionRespond(taskId, requestId, answers, dismissed);
      set((state) => {
        const nextSubmitting = { ...state.submitting };
        delete nextSubmitting[key];
        return {
          pending: state.pending.filter(
            (item) => questionKey(item.taskId, item.requestId) !== key,
          ),
          submitting: nextSubmitting,
        };
      });
    } catch (failure) {
      const code = errorCode(failure);
      set((state) => {
        const nextSubmitting = { ...state.submitting };
        delete nextSubmitting[key];
        return {
          pending:
            code === "not_found"
              ? state.pending.filter(
                  (item) => questionKey(item.taskId, item.requestId) !== key,
                )
              : state.pending,
          submitting: nextSubmitting,
        };
      });
      toast(
        t("question.card.submitFailed", { error: errorText(failure) }),
        "error",
      );
      throw failure;
    }
  },

  connect: () => {
    connectionRefs += 1;
    if (!disconnectActive) {
      const stopEvents = api.onTaskEvent((envelope) => {
        get().applyEvent(envelope);
      });
      const stopTasks = api.onTaskUpdated((task) => {
        set((state) => {
          let changed = false;
          const next = state.pending.map((item) => {
            if (
              item.taskId === task.id &&
              (item.taskTitle !== task.title || item.provider !== task.provider)
            ) {
              changed = true;
              return {
                ...item,
                taskTitle: task.title,
                provider: task.provider,
              };
            }
            return item;
          });
          return changed ? { pending: next } : state;
        });
      });
      void get().load();
      disconnectActive = () => {
        stopEvents();
        stopTasks();
      };
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      connectionRefs = Math.max(0, connectionRefs - 1);
      if (connectionRefs === 0 && disconnectActive) {
        const stop = disconnectActive;
        disconnectActive = null;
        stop();
      }
    };
  },

  reset: () => {
    connectionEpoch += 1;
    if (disconnectActive) {
      const stop = disconnectActive;
      disconnectActive = null;
      stop();
    }
    connectionRefs = 0;
    set({
      pending: [],
      ready: false,
      submitting: {},
    });
  },
}));
