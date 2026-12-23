import type {
  ApprovalPolicy,
  Effort,
  ModelInfo,
  SlashCommand,
  Task,
} from "@braid/protocol-ts";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Clock3,
  HelpCircle,
  LoaderCircle,
  Pencil,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  Button,
  DropdownMenu,
  IconButton,
  Kbd,
  Tooltip,
  toast,
} from "../../components/ui";
import { useI18n, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import {
  canPrompt,
  type QueuedPrompt,
  useQueueStore,
} from "../../stores/queue";
import {
  EMPTY_REVIEW_COMMENTS,
  formatReviewCommentsForPrompt,
  useReviewCommentsStore,
} from "../../stores/review-comments";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import {
  useAvailableCommands,
  usePendingPermissions,
  usePendingQuestions,
  useTranscriptStore,
  useTurns,
  useUserPromptHistory,
} from "../../stores/transcript";
import { useSelectedTask, useUiStore } from "../../stores/ui";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { ContinuationBanner } from "../conversation/ContinuationBanner";
import {
  detectContinuation,
  detectQuotaHandoff,
  dismissContinuation,
  dismissQuotaHandoff,
  isContinuationDismissed,
  isQuotaHandoffDismissed,
  isTaskActive,
} from "../conversation/continuation-detect";
import { QuotaHandoffBanner } from "../conversation/QuotaHandoffBanner";
import {
  parseBtwCommand,
  triggerSideQuestion,
} from "../conversation/SideQuestion";
import { HandoffDialog } from "../handoff";
import type { HandoffDialogMode } from "../handoff/HandoffDialog";
import { useProviderConfigsStore } from "../settings/provider-meta";
import { ContextWindowRing } from "../usage/ContextWindowRing";
import { ModelEffortPicker } from "./ModelEffortPicker";
import {
  alignEffortForModel,
  approvalLabels,
  approvalOptions,
  useProviderCommands,
  useProviderModels,
} from "./options";
import { PromptEditor } from "./PromptEditor";
import { emptyDraft, type PromptDraft, promptError } from "./prompt";
import { ReviewCommentsTray } from "./ReviewCommentsTray";
import {
  VoiceInputButton,
  type VoiceSelectionSnapshot,
} from "./VoiceInputButton";
import { insertTranscribedText } from "./voice-recorder";

interface QueueEditorProps {
  item: QueuedPrompt;
  task: Task;
  imageSupport: boolean;
  commands: readonly SlashCommand[];
}

function focusMainComposerInput() {
  document
    .querySelector<HTMLTextAreaElement>("[data-braid-composer-input]")
    ?.focus();
}

function QueueEditor({ item, task, imageSupport, commands }: QueueEditorProps) {
  const t = useT();
  const [draft, setDraft] = useState(item.draft);
  const workspaceId = isScratchWorkspace(task.workspaceId)
    ? null
    : task.workspaceId;
  const finishEdit = (next?: PromptDraft) => {
    useQueueStore.getState().endEdit(task.id, next);
    focusMainComposerInput();
  };
  return (
    <PromptEditor
      label={t("composer.task.editQueued")}
      submitLabel={t("composer.task.saveQueued")}
      kind="edit"
      workspaceId={workspaceId}
      cwd={task.cwd}
      imageSupport={imageSupport}
      commands={commands}
      draft={draft}
      update={setDraft}
      onCancel={() => finishEdit()}
      controls={
        <Button variant="ghost" onClick={() => finishEdit()}>
          {t("composer.task.cancelEdit")}
        </Button>
      }
      onSubmit={(next) => finishEdit(next)}
    />
  );
}

interface HandoffPresetState {
  mode: Exclude<HandoffDialogMode, "handoff">;
  targetProvider: string | null;
}

/**
 * Self-contained wrapper so streaming `messageDelta` updates never re-render
 * `TaskComposer` or scan transcript arrays while a task is actively running.
 */
function SessionHandoffBanners({
  task,
  disabled,
  onOpenHandoff,
}: {
  task: Task;
  disabled: boolean;
  onOpenHandoff: (preset: HandoffPresetState) => void;
}) {
  const [dismissVersion, setDismissVersion] = useState(0);
  const eligible = !task.archived && !isTaskActive(task.status);

  const providers = useProvidersStore((state) => state.providers);
  const usageByProvider = useProvidersStore((state) => state.usage);
  const configs = useProviderConfigsStore((state) => state.configs);
  const hosts = useSshHostsStore((state) => state.hosts);
  const workspace = useWorkspacesStore((state) =>
    state.workspaces.find(({ id }) => id === task.workspaceId),
  );

  const lastIssueItem = useTranscriptStore((store) => {
    if (!eligible) return null;
    const items = store.tasks[task.id]?.items;
    if (!items || items.length === 0) return null;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (item.kind === "error") return item;
      if (item.kind === "notice" && item.level !== "info") return item;
      if (item.kind === "turnSeparator" && item.stopReason === "endTurn") {
        return null;
      }
    }
    return null;
  });

  const contextWindow = useTranscriptStore((store) => {
    if (!eligible) return null;
    return store.tasks[task.id]?.contextWindow ?? null;
  });

  const turnCount = useTranscriptStore((store) => {
    if (!eligible) return 0;
    const state = store.tasks[task.id];
    if (!state) return 0;
    if (state.turns.length > 0) return state.turns.length;
    let count = 0;
    for (const item of state.items) {
      if (item.kind === "user") count += 1;
    }
    return count;
  });

  const lastMessageTs = useTranscriptStore((store) => {
    if (!eligible) return null;
    const state = store.tasks[task.id];
    if (!state) return null;
    const lastItemTs = state.items.at(-1)?.ts ?? 0;
    const lastTurn = state.turns.at(-1);
    const lastTurnTs = lastTurn?.completedAt ?? lastTurn?.startedAt ?? 0;
    const latest = Math.max(lastItemTs, lastTurnTs);
    return latest > 0 ? latest : null;
  });

  if (!eligible) return null;
  // Tie dismissal reads to local state increments after user dismissal clicks.
  void dismissVersion;

  const quotaSuggestion = detectQuotaHandoff({
    task,
    workspace,
    providers,
    configs,
    hosts,
    usageByProvider,
    lastIssueItem,
  });

  if (
    quotaSuggestion &&
    !isQuotaHandoffDismissed(task.id, quotaSuggestion.dismissKey)
  ) {
    return (
      <QuotaHandoffBanner
        suggestion={quotaSuggestion}
        disabled={disabled}
        onHandoff={(targetProviderId) =>
          onOpenHandoff({
            mode: "quota",
            targetProvider: targetProviderId ?? null,
          })
        }
        onDismiss={() => {
          dismissQuotaHandoff(task.id, quotaSuggestion.dismissKey);
          setDismissVersion((value) => value + 1);
        }}
      />
    );
  }

  const continuationSuggestion = detectContinuation({
    task,
    contextWindow,
    turnCount,
    lastMessageTs,
  });

  if (
    continuationSuggestion &&
    !isContinuationDismissed(task.id, continuationSuggestion)
  ) {
    return (
      <ContinuationBanner
        suggestion={continuationSuggestion}
        disabled={disabled}
        onContinue={() =>
          onOpenHandoff({
            mode: "continue",
            targetProvider: task.provider,
          })
        }
        onDismiss={() => {
          dismissContinuation(task.id, continuationSuggestion);
          setDismissVersion((value) => value + 1);
        }}
      />
    );
  }

  return null;
}

function TaskComposer({ task }: { task: Task }) {
  const { locale, t } = useI18n();
  const provider = useProvidersStore((state) =>
    state.providers.find(({ id }) => id === task.provider),
  );
  const draft = useDraftsStore((state) => state.drafts[task.id] ?? emptyDraft);
  const queue = useQueueStore((state) => state.queues[task.id]);
  const sendingDirect = useQueueStore((state) =>
    Boolean(state.direct[task.id]),
  );
  const imageSupport = provider?.capabilities.images === true;
  const isScratch = isScratchWorkspace(task.workspaceId);
  const promptHistory = useUserPromptHistory(task.id);
  const currentTurn = useTurns(task.id).at(-1);
  const permissions = usePendingPermissions(task.id);
  const pendingQuestions = usePendingQuestions(task.id);
  const hasPendingPromptQuestion = pendingQuestions.some(
    (item) => item.mode === "promptReply",
  );
  const imageBlockedByQuestion =
    hasPendingPromptQuestion && draft.images.length > 0;
  const liveCommands = useAvailableCommands(task.id);
  const { commands: fallbackCommands, pending: fallbackCommandsPending } =
    useProviderCommands(
      task.provider,
      isScratch ? null : task.workspaceId,
      liveCommands.length === 0,
    );
  const commands = liveCommands.length > 0 ? liveCommands : fallbackCommands;
  const commandsPending = liveCommands.length === 0 && fallbackCommandsPending;
  const { models, failed: modelListFailed } = useProviderModels(provider?.id);
  const [error, setError] = useState("");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [handoffPreset, setHandoffPreset] = useState<HandoffPresetState | null>(
    null,
  );
  const [changingModel, setChangingModel] = useState(false);
  const [changingPolicy, setChangingPolicy] = useState(false);
  const [pendingEffort, setPendingEffort] = useState<{
    base: Effort | null;
    value: Effort | null;
  } | null>(null);
  const [steering, setSteering] = useState(false);
  const steeringRef = useRef(false);
  const [steerableTurn, setSteerableTurn] = useState<string | null>(null);
  // Bind the control to the visible turn, even if the task starts a new turn
  // before the capability probe or the steer RPC returns.
  const visibleTurn =
    task.status === "running" &&
    !task.archived &&
    !permissions.length &&
    !pendingQuestions.length &&
    currentTurn?.stopReason === null
      ? currentTurn.id
      : null;
  useEffect(() => {
    setSteerableTurn(null);
    if (!visibleTurn) return;
    let cancelled = false;
    void api
      .taskSteeringTurn(task.id)
      .then((id) => {
        if (!cancelled && id === visibleTurn) setSteerableTurn(id);
      })
      .catch(() => {
        /* Leave the normal queue available on old hosts. */
      });
    return () => {
      cancelled = true;
    };
  }, [task.id, visibleTurn]);

  async function steer() {
    const liveDraft = useDraftsStore.getState().drafts[task.id] ?? draft;
    if (
      !visibleTurn ||
      steerableTurn !== visibleTurn ||
      steeringRef.current ||
      liveDraft.images.length > 0 ||
      liveDraft.files?.length ||
      !liveDraft.text.trim() ||
      liveDraft.text.trimStart().startsWith("/")
    )
      return;
    const text = liveDraft.text;
    steeringRef.current = true;
    setSteering(true);
    setError("");
    try {
      await api.taskSteer(task.id, visibleTurn, text);
      useDraftsStore.getState().clear(task.id, liveDraft);
    } catch (failure) {
      setError(t("composer.task.steerFailed", { error: promptError(failure) }));
    } finally {
      steeringRef.current = false;
      setSteering(false);
    }
  }

  const canSend = canPrompt(task.status);
  const running = !canSend;
  const editable = !task.archived && !steering;
  const canSwitchPolicy =
    canSend &&
    editable &&
    !changingPolicy &&
    !changingModel &&
    pendingEffort === null &&
    !queue?.sendingId &&
    !sendingDirect;
  const editing = queue?.items.find(({ id }) => id === queue.editingId);
  let latestEditable: QueuedPrompt | undefined;
  if (!editing && editable && queue) {
    for (let index = queue.items.length - 1; index >= 0; --index) {
      const candidate = queue.items[index];
      if (candidate.id !== queue.sendingId) {
        latestEditable = candidate;
        break;
      }
    }
  }
  const canSwitchModel =
    Boolean(provider?.capabilities.setModel) &&
    models.length > 0 &&
    canSend &&
    !task.archived &&
    !changingPolicy &&
    !changingModel &&
    !queue?.sendingId &&
    !sendingDirect;
  const pickerDisabled =
    !canSend ||
    task.archived ||
    changingModel ||
    changingPolicy ||
    Boolean(queue?.sendingId) ||
    sendingDirect;

  const activeEffort =
    pendingEffort !== null && pendingEffort.base === task.effort
      ? pendingEffort.value
      : task.effort;

  useEffect(() => () => useQueueStore.getState().endEdit(task.id), [task.id]);

  async function handleSelectEffort(nextEffort: Effort | null) {
    if (nextEffort === activeEffort) return;
    setPendingEffort({ base: task.effort, value: nextEffort });
    setError("");
    try {
      await api.taskSetEffort(task.id, nextEffort);
      useTasksStore.getState().upsert({ ...task, effort: nextEffort });
    } catch (failure) {
      const message = t("composer.task.switchEffortFailed", {
        error: promptError(failure),
      });
      toast(message, "error");
    } finally {
      setPendingEffort(null);
    }
  }

  async function handleSelectModel(nextModel: ModelInfo) {
    setChangingModel(true);
    setError("");
    const alignedEffort = alignEffortForModel(activeEffort, nextModel);
    const shouldUpdateModel = nextModel.id !== task.model;
    const shouldUpdateEffort = alignedEffort !== activeEffort;

    try {
      if (shouldUpdateModel) {
        await api.taskSetModel(task.id, nextModel.id);
      }
      if (shouldUpdateEffort) {
        setPendingEffort({ base: task.effort, value: alignedEffort });
        await api.taskSetEffort(task.id, alignedEffort);
      }
      if (shouldUpdateModel || shouldUpdateEffort) {
        useTasksStore.getState().upsert({
          ...task,
          model: nextModel.id,
          effort: alignedEffort,
        });
      }
    } catch (failure) {
      const message = t("composer.task.switchModelFailed", {
        error: promptError(failure),
      });
      setError(message);
      toast(message, "error");
    } finally {
      setPendingEffort(null);
      setChangingModel(false);
    }
  }

  async function handleSelectPolicy(policy: ApprovalPolicy) {
    if (!canSwitchPolicy || policy === task.approvalPolicy) return;
    setChangingPolicy(true);
    try {
      await useTasksStore
        .getState()
        .update(task.id, { approvalPolicy: policy });
    } catch (failure) {
      toast(
        t("composer.task.switchPolicyFailed", { error: promptError(failure) }),
        "error",
      );
    } finally {
      setChangingPolicy(false);
    }
  }

  async function submit(next: PromptDraft) {
    const liveDraft = useDraftsStore.getState().drafts[task.id] ?? next;
    if (
      !task.archived &&
      liveDraft.images.length === 0 &&
      !liveDraft.files?.length
    ) {
      const btw = parseBtwCommand(liveDraft.text);
      if (btw) {
        setError("");
        useDraftsStore.getState().clear(task.id, liveDraft);
        triggerSideQuestion(task.id, btw.question);
        return;
      }
    }
    if (hasPendingPromptQuestion && liveDraft.images.length > 0) {
      setError(t("composer.question.imageBlocked"));
      return;
    }
    const store = useQueueStore.getState();
    const latest = useTasksStore
      .getState()
      .tasks.find(({ id }) => id === task.id);
    if (store.direct[task.id] || steeringRef.current) return;

    const pendingComments =
      useReviewCommentsStore.getState().byTask[task.id] ??
      EMPTY_REVIEW_COMMENTS;
    const sentCommentIds = pendingComments.map((item) => item.id);
    const commentsBlock = formatReviewCommentsForPrompt(pendingComments);
    const mergedText = [liveDraft.text.trim(), commentsBlock]
      .filter(Boolean)
      .join("\n\n");
    const effectiveDraft: PromptDraft = commentsBlock
      ? { ...liveDraft, text: mergedText }
      : liveDraft;

    setError("");
    try {
      const useDirect = Boolean(
        latest && canPrompt(latest.status) && !store.queues[task.id],
      );
      let accepted = useDirect
        ? await store.sendDirect(task.id, effectiveDraft)
        : store.enqueue(task.id, effectiveDraft);
      if (!accepted && useDirect && !useQueueStore.getState().direct[task.id]) {
        accepted = useQueueStore.getState().enqueue(task.id, effectiveDraft);
      }
      if (accepted) {
        useDraftsStore.getState().clear(task.id, liveDraft);
        if (sentCommentIds.length > 0) {
          useReviewCommentsStore
            .getState()
            .removeComments(task.id, sentCommentIds);
        }
      }
    } catch (failure) {
      setError(
        t("composer.task.sendMessageFailed", { error: promptError(failure) }),
      );
    }
  }

  function handleVoiceTranscript(
    text: string,
    selection: VoiceSelectionSnapshot,
  ) {
    let nextCaret = 0;
    useDraftsStore.getState().update(task.id, (current) => {
      const merged = insertTranscribedText(
        current.text,
        text,
        selection.start,
        selection.end,
      );
      nextCaret = merged.caret;
      return { ...current, text: merged.text };
    });
    const inputEl = document.querySelector<HTMLTextAreaElement>(
      "[data-braid-composer-input]",
    );
    if (!inputEl) return;
    inputEl.focus();
    window.requestAnimationFrame(() => {
      if (document.activeElement !== inputEl) return;
      inputEl.setSelectionRange(nextCaret, nextCaret);
    });
  }

  const policyLabel = approvalLabels[task.approvalPolicy];

  return (
    <section className="task-composer" aria-label={t("composer.task.aria")}>
      {queue && (
        <section
          className="prompt-queue"
          aria-label={t("composer.task.queueAria")}
        >
          <div className="prompt-queue-heading">
            <Clock3 size={14} aria-hidden="true" />{" "}
            {t("composer.task.queuedHeading", { count: queue.items.length })}
            {latestEditable && <Kbd>Alt+↑</Kbd>}
          </div>
          <ul>
            {queue.items.map((item, index) => {
              const preview = [
                item.draft.text.trim(),
                [...(item.draft.files ?? []), ...item.draft.images]
                  .map(({ name }) => name)
                  .join(locale === "zh-CN" ? "、" : ", "),
              ]
                .filter(Boolean)
                .join(" · ");
              const itemState =
                queue.sendingId === item.id
                  ? "sending"
                  : index === 0 && queue.error !== undefined
                    ? "failed"
                    : queue.paused
                      ? "needs-confirm"
                      : "waiting";
              return (
                <li key={item.id}>
                  <span className="prompt-queue-preview" title={preview}>
                    {preview}
                  </span>
                  {item.memoryOnly && (
                    <span className="prompt-queue-warning">
                      {t("composer.task.memoryOnly")}
                    </span>
                  )}
                  <span className="prompt-queue-state" data-state={itemState}>
                    {itemState === "sending" ? (
                      <LoaderCircle
                        size={12}
                        className="prompt-queue-spinner"
                        aria-hidden="true"
                      />
                    ) : itemState === "failed" ? (
                      <AlertCircle size={12} aria-hidden="true" />
                    ) : itemState === "needs-confirm" ? (
                      <AlertTriangle size={12} aria-hidden="true" />
                    ) : (
                      <Clock3 size={12} aria-hidden="true" />
                    )}
                    {itemState === "sending"
                      ? t("composer.task.sending")
                      : itemState === "failed"
                        ? t("composer.task.queueFailed")
                        : itemState === "needs-confirm"
                          ? t("composer.task.queuePaused")
                          : t("composer.task.queueWaiting")}
                  </span>
                  {itemState !== "sending" && (
                    <>
                      <IconButton
                        label={t("composer.task.editQueuedAria", {
                          index: index + 1,
                        })}
                        disabled={Boolean(editing) || task.archived}
                        onClick={() =>
                          useQueueStore.getState().beginEdit(task.id, item.id)
                        }
                      >
                        <Pencil size={13} aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={t("composer.task.removeQueuedAria", {
                          index: index + 1,
                        })}
                        onClick={() =>
                          useQueueStore.getState().remove(task.id, item.id)
                        }
                      >
                        <X size={14} aria-hidden="true" />
                      </IconButton>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
          {queue.items.some((item) => item.memoryOnly) && (
            <div role="status" className="prompt-queue-warning">
              {t("composer.task.storageUnavailable")}
            </div>
          )}
          {queue.paused && !queue.sendingId && queue.error === undefined && (
            <div className="prompt-queue-recovery">
              <span role="status">
                {queue.paused === "unconfirmed"
                  ? t("composer.task.unconfirmed")
                  : queue.paused === "interrupted"
                    ? t("composer.task.queueInterrupted")
                    : t("composer.task.queueRestored")}
              </span>
              <Button
                variant="ghost"
                disabled={Boolean(editing)}
                onClick={() => useQueueStore.getState().discard(task.id)}
              >
                {t("composer.task.discardQueue")}
              </Button>
              <Button
                disabled={
                  task.archived || Boolean(editing) || hasPendingPromptQuestion
                }
                onClick={() => useQueueStore.getState().resume(task.id)}
              >
                {queue.paused === "unconfirmed"
                  ? t("composer.task.resendQueue")
                  : t("composer.task.resumeQueue")}
              </Button>
            </div>
          )}
          {queue.error !== undefined && (
            <div className="prompt-queue-error" role="status">
              <span>
                {t("composer.task.sendFailed", { error: queue.error })}
              </span>
              {queue.items[0] && (
                <Button
                  variant="ghost"
                  disabled={Boolean(editing)}
                  onClick={() =>
                    useQueueStore.getState().remove(task.id, queue.items[0].id)
                  }
                >
                  {t("composer.task.discardFailed")}
                </Button>
              )}
              <Button
                disabled={!canSend || task.archived || Boolean(editing)}
                onClick={() => useQueueStore.getState().retry(task.id)}
              >
                {t("composer.task.retrySend")}
              </Button>
            </div>
          )}
          {editing && (
            <QueueEditor
              key={editing.id}
              item={editing}
              task={task}
              imageSupport={imageSupport}
              commands={commands}
            />
          )}
        </section>
      )}
      {task.status === "disconnected" && (
        <div className="prompt-note" role="status">
          {t("composer.task.hibernated")}
        </div>
      )}
      {hasPendingPromptQuestion && (
        <div
          className={
            imageBlockedByQuestion
              ? "prompt-question-banner prompt-question-banner--blocked"
              : "prompt-question-banner"
          }
          role={imageBlockedByQuestion ? "alert" : "status"}
        >
          {imageBlockedByQuestion ? (
            <AlertTriangle size={14} aria-hidden="true" />
          ) : (
            <HelpCircle size={14} aria-hidden="true" />
          )}
          <span className="prompt-question-banner-text">
            {imageBlockedByQuestion
              ? t("composer.question.imageBlocked")
              : t("composer.question.bannerHint")}
          </span>
          {imageBlockedByQuestion && (
            <Button
              type="button"
              variant="ghost"
              className="prompt-question-banner-action"
              onClick={() => {
                setError("");
                useDraftsStore
                  .getState()
                  .update(task.id, (current) => ({ ...current, images: [] }));
              }}
            >
              {t("composer.question.removeImages")}
            </Button>
          )}
        </div>
      )}
      {(error || modelListFailed) && (
        <div className="prompt-feedback" role="status">
          {error || t("composer.task.modelsLoadFailed")}
        </div>
      )}
      {voiceError && (
        <div className="voice-error-banner" role="status">
          <span className="voice-error-banner-text">{voiceError}</span>
          <Button
            type="button"
            variant="ghost"
            className="voice-error-banner-action"
            onClick={() => useUiStore.getState().openSettings("general")}
          >
            {t("voice.openSettings")}
          </Button>
          <IconButton
            label={t("voice.dismissError")}
            onClick={() => setVoiceError(null)}
          >
            <X size={13} aria-hidden="true" />
          </IconButton>
        </div>
      )}
      <SessionHandoffBanners
        task={task}
        disabled={!editable || changingModel || changingPolicy || sendingDirect}
        onOpenHandoff={setHandoffPreset}
      />
      <ReviewCommentsTray
        taskId={task.id}
        disabled={!editable || changingModel || changingPolicy || sendingDirect}
        sending={sendingDirect}
        onSendComments={() => void submit(draft)}
      />
      <PromptEditor
        label={t("composer.task.inputLabel")}
        placeholder={
          isScratch
            ? t("composer.task.placeholderScratch")
            : t("composer.task.placeholderWorkspace")
        }
        submitLabel={
          sendingDirect
            ? t("composer.task.sending")
            : t("composer.task.sendMessage")
        }
        sending={sendingDirect}
        kind="task"
        draft={draft}
        update={(change) => {
          if (useQueueStore.getState().direct[task.id] || steeringRef.current)
            return;
          useDraftsStore.getState().update(task.id, change);
        }}
        workspaceId={isScratch ? null : task.workspaceId}
        cwd={task.cwd}
        imageSupport={imageSupport && !hasPendingPromptQuestion}
        commands={commands}
        commandsPending={commandsPending}
        history={promptHistory}
        historyKey={task.id}
        onEditLatest={
          latestEditable
            ? () =>
                useQueueStore.getState().beginEdit(task.id, latestEditable.id)
            : undefined
        }
        disabled={!editable || changingModel || changingPolicy || sendingDirect}
        readOnly={sendingDirect || steering}
        onSteer={
          visibleTurn && steerableTurn === visibleTurn ? steer : undefined
        }
        onSubmit={submit}
        onStop={
          running
            ? () => {
                setError("");
                void useTasksStore
                  .getState()
                  .cancel(task.id)
                  .catch((failure) =>
                    setError(
                      t("composer.task.stopFailed", {
                        error: promptError(failure),
                      }),
                    ),
                  );
              }
            : undefined
        }
        leftControls={
          <DropdownMenu.Root>
            <Tooltip
              content={
                task.archived
                  ? t("composer.task.policyArchived")
                  : !canSend || queue?.sendingId
                    ? t("composer.task.policyWaitTurn")
                    : task.approvalPolicy === "fullAuto"
                      ? t("composer.task.policyFullAutoTooltip")
                      : t("composer.task.policyTooltip", {
                          policy: policyLabel,
                        })
              }
              side="top"
            >
              <span className="prompt-policy-control">
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="prompt-ghost-trigger prompt-policy-trigger"
                    data-policy={task.approvalPolicy}
                    aria-label={t("compare.launcher.approvalLabel")}
                    disabled={!canSwitchPolicy}
                  >
                    {task.approvalPolicy === "fullAuto" && (
                      <span className="prompt-policy-dot" aria-hidden="true" />
                    )}
                    {policyLabel}
                  </button>
                </DropdownMenu.Trigger>
              </span>
            </Tooltip>
            <DropdownMenu.Content align="start" side="top" sideOffset={8}>
              <DropdownMenu.Label className="ui-menu-label">
                {t("compare.launcher.approvalLabel")}
              </DropdownMenu.Label>
              {approvalOptions.map((option) => (
                <DropdownMenu.Item
                  key={option.value}
                  data-danger={option.value === "fullAuto" || undefined}
                  onSelect={() => void handleSelectPolicy(option.value)}
                >
                  <span>{option.label}</span>
                  {option.value === task.approvalPolicy && (
                    <Check
                      size={14}
                      className="prompt-menu-check"
                      aria-hidden="true"
                    />
                  )}
                </DropdownMenu.Item>
              ))}
            </DropdownMenu.Content>
          </DropdownMenu.Root>
        }
        rightControls={
          <>
            <ContextWindowRing taskId={task.id} />
            <ModelEffortPicker
              provider={provider}
              providerFallbackId={task.provider}
              models={models}
              selectedModelId={task.model}
              selectedEffort={activeEffort}
              disabled={pickerDisabled}
              allowProviderSwitch={false}
              canSwitchModel={canSwitchModel}
              triggerAriaLabel={t("composer.task.pickerAria")}
              onSelectModel={(nextModel) => void handleSelectModel(nextModel)}
              onSelectEffort={(nextEffort) =>
                void handleSelectEffort(nextEffort)
              }
            />
            <VoiceInputButton
              disabled={!editable || sendingDirect}
              onTranscript={handleVoiceTranscript}
              onVoiceError={setVoiceError}
            />
          </>
        }
      />
      {handoffPreset && (
        <HandoffDialog
          key={`${task.id}:${handoffPreset.mode}:${handoffPreset.targetProvider ?? ""}`}
          task={task}
          mode={handoffPreset.mode}
          initialTargetProvider={handoffPreset.targetProvider}
          onClose={() => setHandoffPreset(null)}
        />
      )}
    </section>
  );
}

/** Composer for the selected task, mounted by the application shell. */
export function Composer() {
  const task = useSelectedTask();
  return task ? <TaskComposer key={task.id} task={task} /> : null;
}
