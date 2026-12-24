import type {
  ProviderId,
  ProviderInfo,
  SideQuestionMode,
  Task,
} from "@braid/protocol-ts";
import {
  Check,
  Copy,
  LoaderCircle,
  MessageCircleQuestion,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { Markdown } from "../../components/markdown";
import {
  Button,
  IconButton,
  Popover,
  Select,
  Textarea,
  toast,
} from "../../components/ui";
import { t, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { useProviderModels } from "../composer/options";
import { parseRemoteProviderId } from "../settings/provider-meta";
import "./side-question.css";

const MAX_HISTORY_ITEMS = 10;
const MAX_QUESTION_LENGTH = 4096;
const DEFAULT_SENTINEL = "__default__";

export interface SideQuestionEntry {
  id: string;
  question: string;
  answer: string;
  mode: SideQuestionMode;
  provider: ProviderId;
  model: string | null;
  durationMs: number;
  createdAt: number;
}

export interface TaskSideQuestionState {
  open: boolean;
  draft: string;
  pending: boolean;
  pendingQuestion?: string;
  requestToken?: number;
  error?: string;
  providerOverride: ProviderId | null;
  modelOverride: string | null;
  history: SideQuestionEntry[];
  focusSeq: number;
}

const DEFAULT_TASK_STATE: TaskSideQuestionState = {
  open: false,
  draft: "",
  pending: false,
  providerOverride: null,
  modelOverride: null,
  history: [],
  focusSeq: 0,
};

let nextRequestToken = 1;
let nextEntrySeq = 1;

// Keep up to 10 in-memory side-question exchanges per task across task switches.
const useSideQuestions = create<Partial<Record<string, TaskSideQuestionState>>>(
  () => ({}),
);

useTasksStore.subscribe(({ tasks }, previous) => {
  if (tasks === previous.tasks) return;
  const current = useSideQuestions.getState();
  const ids = Object.keys(current);
  if (!ids.length) return;
  const live = new Set(tasks.map((task) => task.id));
  if (ids.some((id) => !live.has(id))) {
    useSideQuestions.setState(
      Object.fromEntries(
        ids.filter((id) => live.has(id)).map((id) => [id, current[id]]),
      ),
      true,
    );
  }
});

function getTaskState(taskId: string): TaskSideQuestionState {
  return useSideQuestions.getState()[taskId] ?? DEFAULT_TASK_STATE;
}

function patchTaskState(
  taskId: string,
  updater: (current: TaskSideQuestionState) => TaskSideQuestionState,
) {
  useSideQuestions.setState((store) => ({
    ...store,
    [taskId]: updater(store[taskId] ?? DEFAULT_TASK_STATE),
  }));
}

/** Resets all in-memory side-question state (intended for tests). */
export function resetSideQuestionStore() {
  useSideQuestions.setState({}, true);
}

/** Parses `/btw` or `/btw <question>` input from the main composer. */
export function parseBtwCommand(text: string): { question: string } | null {
  const match = /^\/btw(?:[\s\u3000]+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  return { question: (match[1] ?? "").trim() };
}

function formatSideQuestionError(error: unknown): string {
  const code =
    error && typeof error === "object" && "code" in error ? error.code : null;
  const message =
    error && typeof error === "object" && "message" in error
      ? String(error.message)
      : String(error);
  if (code === "not_implemented") {
    return t("sideQuestion.unsupported");
  }
  if (message.toLowerCase().includes("no settled")) {
    return t("sideQuestion.noReply");
  }
  if (code === "provider_unavailable" && !message.trim()) {
    return t("sideQuestion.providerUnavailable");
  }
  return message;
}

function formatProviderName(
  providerId: ProviderId,
  providers: readonly ProviderInfo[],
): string {
  const found = providers.find((item) => item.id === providerId);
  if (found) return found.displayName;
  const remote = parseRemoteProviderId(providerId);
  if (remote) {
    return remote.isCustomAcp ? remote.slug : remote.kind;
  }
  return providerId.startsWith("acp:") ? providerId.slice(4) : providerId;
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) {
    return t("sideQuestion.durationMs", {
      ms: Math.max(0, Math.round(durationMs)),
    });
  }
  return t("sideQuestion.durationSec", { sec: (durationMs / 1000).toFixed(1) });
}

async function submitSideQuestion(
  taskId: string,
  rawQuestion: string,
  source: "panel" | "composer",
) {
  const trimmed = rawQuestion.trim();
  if (!trimmed || [...trimmed].length > MAX_QUESTION_LENGTH) return;
  const current = getTaskState(taskId);
  if (current.pending) return;

  const task = useTasksStore
    .getState()
    .tasks.find((item) => item.id === taskId);
  if (task?.archived) return;

  const token = nextRequestToken++;
  const providerOverride = current.providerOverride;
  const modelOverride = current.modelOverride;

  patchTaskState(taskId, (prev) => ({
    ...prev,
    pending: true,
    pendingQuestion: trimmed,
    requestToken: token,
    error: undefined,
  }));

  try {
    const result = await api.taskSideQuestionV2({
      taskId,
      question: trimmed,
      provider: providerOverride,
      model: modelOverride,
    });
    const entry: SideQuestionEntry = {
      id: `sq-${nextEntrySeq++}`,
      question: trimmed,
      answer: result.answer,
      mode: result.mode,
      provider: result.provider,
      model: result.model ?? null,
      durationMs: result.durationMs,
      createdAt: Date.now(),
    };
    patchTaskState(taskId, (prev) => {
      if (prev.requestToken !== token) return prev;
      return {
        ...prev,
        draft: source === "panel" ? "" : prev.draft,
        pending: false,
        pendingQuestion: undefined,
        error: undefined,
        history: [entry, ...prev.history].slice(0, MAX_HISTORY_ITEMS),
      };
    });
  } catch (error) {
    const formatted = formatSideQuestionError(error);
    patchTaskState(taskId, (prev) => {
      if (prev.requestToken !== token) return prev;
      return {
        ...prev,
        draft: source === "composer" ? trimmed : prev.draft,
        pending: false,
        pendingQuestion: undefined,
        error: formatted,
      };
    });
  }
}

/**
 * Opens the side-question popover for `taskId`, optionally submitting `question`
 * immediately (used by Composer `/btw` shortcut interception).
 */
export function triggerSideQuestion(taskId: string, question?: string) {
  const trimmed = question?.trim() ?? "";
  const current = getTaskState(taskId);
  patchTaskState(taskId, (prev) => ({
    ...prev,
    open: true,
    error: undefined,
    draft: trimmed && prev.pending ? trimmed : prev.draft,
    focusSeq: prev.focusSeq + 1,
  }));
  if (trimmed && !current.pending) {
    void submitSideQuestion(taskId, trimmed, "composer");
  }
}

function clearSideQuestions(taskId: string) {
  patchTaskState(taskId, (prev) => {
    if (prev.pending) return prev;
    return {
      ...prev,
      draft: "",
      error: undefined,
      history: [],
    };
  });
}

/** Universal `/btw` side-question popover for any non-archived task. */
export function SideQuestion({ task }: { task: Task }) {
  const tr = useT();
  const id = task.id;
  const state = useSideQuestions((store) => store[id]) ?? DEFAULT_TASK_STATE;
  const providers = useProvidersStore((store) => store.providers);
  const workspace = useWorkspacesStore((store) =>
    store.workspaces.find((ws) => ws.id === task.workspaceId),
  );
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const isScratch = isScratchWorkspace(task.workspaceId);
  const taskHost =
    workspace?.sshHostId ??
    parseRemoteProviderId(task.provider)?.hostId ??
    null;

  const compatibleProviders = useMemo(
    () =>
      providers.filter((provider) => {
        if (provider.status !== "ready" || provider.id === task.provider) {
          return false;
        }
        if (isScratch) return true;
        const providerHost = parseRemoteProviderId(provider.id)?.hostId ?? null;
        return providerHost === taskHost;
      }),
    [providers, task.provider, isScratch, taskHost],
  );

  const effectiveProviderId = state.providerOverride ?? task.provider;
  const { models } = useProviderModels(effectiveProviderId);

  const providerOptions = useMemo(() => {
    const currentName = formatProviderName(task.provider, providers);
    return [
      {
        value: DEFAULT_SENTINEL,
        label: tr("sideQuestion.providerFollow", { provider: currentName }),
      },
      ...compatibleProviders.map((provider) => ({
        value: provider.id,
        label: provider.displayName,
      })),
    ];
  }, [task.provider, providers, compatibleProviders, tr]);

  const modelOptions = useMemo(
    () => [
      { value: DEFAULT_SENTINEL, label: tr("sideQuestion.modelDefault") },
      ...models.map((model) => ({
        value: model.id,
        label: model.displayName,
      })),
    ],
    [models, tr],
  );

  useEffect(() => {
    void state.focusSeq;
    if (!state.open) return;
    const raf = window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [state.open, state.focusSeq]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const isStarting = task.status === "starting";
  const isOffline = task.status === "disconnected";
  const canAsk =
    !task.archived &&
    !isStarting &&
    !state.pending &&
    state.draft.trim().length > 0;
  const canClear = Boolean(
    !state.pending && (state.draft || state.error || state.history.length > 0),
  );

  const hintText = isStarting
    ? tr("sideQuestion.starting")
    : isOffline
      ? tr("sideQuestion.offline")
      : tr("sideQuestion.hint");

  function handleCopy(entry: SideQuestionEntry) {
    if (!navigator.clipboard?.writeText) {
      toast(tr("sideQuestion.copyFailed"), "error");
      return;
    }
    void navigator.clipboard
      .writeText(entry.answer)
      .then(() => {
        setCopiedId(entry.id);
        toast(tr("sideQuestion.copied"));
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedId((prev) => (prev === entry.id ? null : prev));
        }, 1500);
      })
      .catch(() => {
        toast(tr("sideQuestion.copyFailed"), "error");
      });
  }

  const selectedProviderValue =
    state.providerOverride &&
    compatibleProviders.some((item) => item.id === state.providerOverride)
      ? state.providerOverride
      : DEFAULT_SENTINEL;

  const selectedModelValue =
    state.modelOverride &&
    models.some((item) => item.id === state.modelOverride)
      ? state.modelOverride
      : DEFAULT_SENTINEL;

  return (
    <Popover.Root
      open={state.open}
      onOpenChange={(nextOpen) =>
        patchTaskState(id, (prev) => ({
          ...prev,
          open: nextOpen,
          focusSeq: nextOpen ? prev.focusSeq + 1 : prev.focusSeq,
        }))
      }
    >
      <Popover.Trigger asChild>
        <IconButton
          label={tr("sideQuestion.title")}
          className="conversation-head-icon"
          data-active={state.open || undefined}
        >
          {state.pending ? (
            <LoaderCircle
              size={16}
              className="side-question-spin"
              aria-hidden="true"
            />
          ) : (
            <MessageCircleQuestion size={16} aria-hidden="true" />
          )}
        </IconButton>
      </Popover.Trigger>
      <Popover.Content
        align="end"
        className="side-question"
        aria-label={tr("sideQuestion.title")}
      >
        <div className="side-question-head">
          <strong>{tr("sideQuestion.title")} · /btw</strong>
          {state.history.length > 0 && (
            <span className="side-question-count">
              {tr("sideQuestion.historyCount", { count: state.history.length })}
            </span>
          )}
        </div>
        <small className="side-question-hint">{hintText}</small>

        {(compatibleProviders.length > 0 || models.length > 0) && (
          <div className="side-question-selectors">
            <Select
              label={tr("sideQuestion.providerLabel")}
              className="side-question-select"
              value={selectedProviderValue}
              disabled={state.pending}
              options={providerOptions}
              onValueChange={(value) => {
                const nextProvider = value === DEFAULT_SENTINEL ? null : value;
                patchTaskState(id, (prev) => ({
                  ...prev,
                  providerOverride: nextProvider,
                  modelOverride: null,
                  error: undefined,
                }));
              }}
            />
            {models.length > 0 && (
              <Select
                label={tr("sideQuestion.modelLabel")}
                className="side-question-select"
                value={selectedModelValue}
                disabled={state.pending}
                options={modelOptions}
                onValueChange={(value) => {
                  const nextModel = value === DEFAULT_SENTINEL ? null : value;
                  patchTaskState(id, (prev) => ({
                    ...prev,
                    modelOverride: nextModel,
                    error: undefined,
                  }));
                }}
              />
            )}
          </div>
        )}

        <Textarea
          ref={textareaRef}
          rows={3}
          maxLength={MAX_QUESTION_LENGTH}
          value={state.draft}
          disabled={state.pending || isStarting}
          placeholder={tr("sideQuestion.placeholder")}
          aria-label={tr("sideQuestion.question")}
          onChange={(event) =>
            patchTaskState(id, (prev) => ({
              ...prev,
              draft: event.target.value,
              error: undefined,
            }))
          }
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
              event.preventDefault();
              if (canAsk) {
                void submitSideQuestion(id, state.draft, "panel");
              }
            }
          }}
        />

        <footer>
          <Button
            variant="ghost"
            disabled={!canClear}
            onClick={() => clearSideQuestions(id)}
          >
            <Trash2 size={13} aria-hidden="true" />
            {tr("common.clear")}
          </Button>
          <Button
            variant="primary"
            disabled={!canAsk}
            onClick={() => void submitSideQuestion(id, state.draft, "panel")}
          >
            {tr(state.pending ? "sideQuestion.pending" : "sideQuestion.send")}
          </Button>
        </footer>

        {state.pending && state.pendingQuestion && (
          <div className="side-question-pending" role="status">
            <LoaderCircle
              size={14}
              className="side-question-spin"
              aria-hidden="true"
            />
            <span>
              {tr("sideQuestion.pendingLabel")} {state.pendingQuestion}
            </span>
          </div>
        )}

        {state.error && (
          <div className="side-question-error" role="alert">
            {state.error}
          </div>
        )}

        {state.history.length > 0 && (
          <div
            className="side-question-history"
            role="log"
            data-selection-zone="side-question"
          >
            {state.history.map((entry, index) => (
              <article
                key={entry.id}
                className="side-question-entry"
                data-mode={entry.mode}
              >
                <div className="side-question-entry-question">
                  {entry.question}
                </div>
                <div className="side-question-entry-meta">
                  <span
                    className="side-question-mode-badge"
                    data-mode={entry.mode}
                  >
                    {tr(
                      entry.mode === "native"
                        ? "sideQuestion.mode.native"
                        : "sideQuestion.mode.isolated",
                    )}
                  </span>
                  <span className="side-question-provider-meta">
                    {formatProviderName(entry.provider, providers)}
                    {entry.model ? ` · ${entry.model}` : ""}
                    {` · ${formatDuration(entry.durationMs)}`}
                  </span>
                  <IconButton
                    label={tr("sideQuestion.copyAnswer")}
                    className="side-question-copy"
                    onClick={() => handleCopy(entry)}
                  >
                    {copiedId === entry.id ? (
                      <Check size={13} aria-hidden="true" />
                    ) : (
                      <Copy size={13} aria-hidden="true" />
                    )}
                  </IconButton>
                </div>
                <div
                  className="side-question-entry-answer"
                  role={index === 0 ? "status" : undefined}
                >
                  <Markdown
                    compact
                    imageContext={{
                      taskId: id,
                      cwd: task.cwd,
                      workspaceId: isScratch ? null : task.workspaceId,
                    }}
                  >
                    {entry.answer}
                  </Markdown>
                </div>
              </article>
            ))}
          </div>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}
