import type {
  ApprovalPolicy,
  Effort,
  ModelInfo,
  SlashCommand,
  Task,
} from "@braid/protocol-ts";
import { Check, Clock3, Pencil, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  Button,
  DropdownMenu,
  IconButton,
  Tooltip,
  toast,
} from "../../components/ui";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import {
  canPrompt,
  type QueuedPrompt,
  useQueueStore,
} from "../../stores/queue";
import { useTasksStore } from "../../stores/tasks";
import {
  useAvailableCommands,
  useTranscriptItems,
} from "../../stores/transcript";
import { useSelectedTask } from "../../stores/ui";
import { isScratchWorkspace } from "../../stores/workspaces";
import { userMessageText } from "../conversation/turn-timeline";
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

interface QueueEditorProps {
  item: QueuedPrompt;
  task: Task;
  imageSupport: boolean;
  commands: readonly SlashCommand[];
}

function QueueEditor({ item, task, imageSupport, commands }: QueueEditorProps) {
  const [draft, setDraft] = useState(item.draft);
  const workspaceId = isScratchWorkspace(task.workspaceId)
    ? null
    : task.workspaceId;
  return (
    <PromptEditor
      label="编辑排队消息"
      submitLabel="保存排队消息"
      kind="edit"
      workspaceId={workspaceId}
      cwd={task.cwd}
      imageSupport={imageSupport}
      commands={commands}
      draft={draft}
      update={setDraft}
      controls={
        <Button
          variant="ghost"
          onClick={() => useQueueStore.getState().endEdit(task.id)}
        >
          取消编辑
        </Button>
      }
      onSubmit={(next) => useQueueStore.getState().endEdit(task.id, next)}
    />
  );
}

function TaskComposer({ task }: { task: Task }) {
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
  const transcriptItems = useTranscriptItems(task.id);
  const promptHistory = useMemo(() => {
    const entries: string[] = [];
    for (const item of transcriptItems) {
      if (item.kind !== "user") continue;
      const text = userMessageText(item.content).trim();
      if (!text || entries[entries.length - 1] === text) continue;
      entries.push(text);
    }
    return entries;
  }, [transcriptItems]);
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
  const [changingModel, setChangingModel] = useState(false);
  const [changingPolicy, setChangingPolicy] = useState(false);
  const [pendingEffort, setPendingEffort] = useState<{
    base: Effort | null;
    value: Effort | null;
  } | null>(null);
  const canSend = canPrompt(task.status);
  const running = !canSend;
  const editable = !task.archived;
  const canSwitchPolicy =
    canSend &&
    editable &&
    !changingPolicy &&
    !changingModel &&
    pendingEffort === null &&
    !queue?.sendingId &&
    !sendingDirect;
  const editing = queue?.items.find(({ id }) => id === queue.editingId);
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
      const message = `无法切换思考档位。${promptError(failure)}`;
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
      const message = `无法切换模型。${promptError(failure)}`;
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
      toast(`无法切换权限策略。${promptError(failure)}`, "error");
    } finally {
      setChangingPolicy(false);
    }
  }

  async function submit(next: PromptDraft) {
    const store = useQueueStore.getState();
    const latest = useTasksStore
      .getState()
      .tasks.find(({ id }) => id === task.id);
    if (store.direct[task.id]) return;
    setError("");
    try {
      const accepted =
        latest && canPrompt(latest.status) && !store.queues[task.id]
          ? await store.sendDirect(task.id, next)
          : store.enqueue(task.id, next);
      if (accepted) useDraftsStore.getState().clear(task.id, next);
    } catch (failure) {
      setError(`无法发送消息。${promptError(failure)}`);
    }
  }

  const policyLabel = approvalLabels[task.approvalPolicy];

  return (
    <section className="task-composer" aria-label="任务输入">
      {queue && (
        <section className="prompt-queue" aria-label="发送队列">
          <div className="prompt-queue-heading">
            <Clock3 size={14} /> 排队中 ({queue.items.length})
          </div>
          <ul>
            {queue.items.map((item, index) => (
              <li key={item.id}>
                <span
                  className="prompt-queue-preview"
                  title={item.draft.text.trim()}
                >
                  {item.draft.text.trim() ||
                    [...item.draft.images, ...(item.draft.files ?? [])]
                      .map(({ name }) => name)
                      .join("、")}
                </span>
                {queue.sendingId === item.id ? (
                  <span>发送中…</span>
                ) : (
                  <>
                    <IconButton
                      label={`编辑第 ${index + 1} 条排队消息`}
                      disabled={Boolean(editing)}
                      onClick={() =>
                        useQueueStore.getState().beginEdit(task.id, item.id)
                      }
                    >
                      <Pencil size={13} />
                    </IconButton>
                    <IconButton
                      label={`删除第 ${index + 1} 条排队消息`}
                      onClick={() =>
                        useQueueStore.getState().remove(task.id, item.id)
                      }
                    >
                      <X size={14} />
                    </IconButton>
                  </>
                )}
              </li>
            ))}
          </ul>
          {queue.error && (
            <div className="prompt-queue-error" role="status">
              <span>发送失败。{queue.error}</span>
              <Button
                disabled={!canSend || task.archived || Boolean(editing)}
                onClick={() => useQueueStore.getState().retry(task.id)}
              >
                重试发送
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
        <div className="prompt-note">会话已休眠，发送消息将自动恢复。</div>
      )}
      {(error || modelListFailed) && (
        <div className="prompt-feedback" role="status">
          {error || "无法加载模型列表"}
        </div>
      )}
      <PromptEditor
        label="继续输入"
        placeholder={
          isScratch
            ? "继续对话，/ 使用命令"
            : "继续输入，@ 引用文件，/ 使用命令"
        }
        submitLabel={sendingDirect ? "发送中…" : "发送消息"}
        sending={sendingDirect}
        kind="task"
        draft={draft}
        update={(change) => useDraftsStore.getState().update(task.id, change)}
        workspaceId={isScratch ? null : task.workspaceId}
        cwd={task.cwd}
        imageSupport={imageSupport}
        commands={commands}
        commandsPending={commandsPending}
        history={promptHistory}
        historyKey={task.id}
        disabled={!editable || changingModel || changingPolicy || sendingDirect}
        onSubmit={submit}
        onStop={
          running
            ? () => {
                setError("");
                void useTasksStore
                  .getState()
                  .cancel(task.id)
                  .catch((failure) =>
                    setError(`无法停止任务。${promptError(failure)}`),
                  );
              }
            : undefined
        }
        leftControls={
          <DropdownMenu.Root>
            <Tooltip
              content={
                task.archived
                  ? "归档会话无法切换审批策略"
                  : !canSend || queue?.sendingId
                    ? "等待当前轮次结束或停止后可切换审批策略"
                    : task.approvalPolicy === "fullAuto"
                      ? "全自动模式：所有操作将自动执行"
                      : `审批策略：${policyLabel}`
              }
              side="top"
            >
              <span className="prompt-policy-control">
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="prompt-ghost-trigger prompt-policy-trigger"
                    data-policy={task.approvalPolicy}
                    aria-label="审批策略"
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
                审批策略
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
              triggerAriaLabel="切换模型与思考档位"
              onSelectModel={(nextModel) => void handleSelectModel(nextModel)}
              onSelectEffort={(nextEffort) =>
                void handleSelectEffort(nextEffort)
              }
            />
          </>
        }
      />
    </section>
  );
}

/** Composer for the selected task, mounted by the application shell. */
export function Composer() {
  const task = useSelectedTask();
  return task ? <TaskComposer key={task.id} task={task} /> : null;
}
