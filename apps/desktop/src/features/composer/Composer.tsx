import type { Task } from "@braid/protocol-ts";
import { Check, Clock3, Pencil, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, DropdownMenu, IconButton, Tooltip } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import {
  canPrompt,
  type QueuedPrompt,
  useQueueStore,
} from "../../stores/queue";
import { useTasksStore } from "../../stores/tasks";
import { useAvailableCommands } from "../../stores/transcript";
import { useSelectedTask } from "../../stores/ui";
import { isScratchWorkspace } from "../../stores/workspaces";
import { ProviderUsageRing } from "../usage/ProviderUsageIndicator";
import {
  approvalLabels,
  effortShortLabels,
  providerLabel,
  useProviderModels,
} from "./options";
import { PromptEditor } from "./PromptEditor";
import { emptyDraft, type PromptDraft, promptError } from "./prompt";

interface QueueEditorProps {
  item: QueuedPrompt;
  task: Task;
  imageSupport: boolean;
  commands: ReturnType<typeof useAvailableCommands>;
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
  const imageSupport = provider?.capabilities.images === true;
  const commands = useAvailableCommands(task.id);
  const { models, failed: modelListFailed } = useProviderModels(provider?.id);
  const [error, setError] = useState("");
  const [changingModel, setChangingModel] = useState(false);
  const canSend = canPrompt(task.status);
  const running = !canSend && task.status !== "failed";
  const editable = !task.archived && task.status !== "failed";
  const isScratch = isScratchWorkspace(task.workspaceId);
  const model = models.find(({ id }) => id === task.model);
  const editing = queue?.items.find(({ id }) => id === queue.editingId);
  const canSwitchModel =
    Boolean(provider?.capabilities.setModel) &&
    models.length > 0 &&
    canSend &&
    !task.archived &&
    !changingModel &&
    !queue?.sendingId;

  useEffect(() => () => useQueueStore.getState().endEdit(task.id), [task.id]);

  async function setModel(value: string) {
    if (value === task.model) return;
    setChangingModel(true);
    setError("");
    try {
      await api.taskSetModel(task.id, value);
    } catch (failure) {
      setError(`无法切换模型。${promptError(failure)}`);
    } finally {
      setChangingModel(false);
    }
  }

  function submit(next: PromptDraft) {
    if (useQueueStore.getState().enqueue(task.id, next))
      useDraftsStore.getState().clear(task.id, next);
  }

  const providerName = provider ? providerLabel(provider) : task.provider;
  const modelName = model?.displayName ?? task.model ?? "默认模型";
  const effortText = task.effort ? effortShortLabels[task.effort] : null;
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
                    item.draft.images.map(({ name }) => name).join("、")}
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
        submitLabel="发送消息"
        kind="task"
        draft={draft}
        update={(change) => useDraftsStore.getState().update(task.id, change)}
        workspaceId={isScratch ? null : task.workspaceId}
        imageSupport={imageSupport}
        commands={commands}
        disabled={!editable || changingModel}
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
          <Tooltip
            content={
              task.approvalPolicy === "fullAuto"
                ? "全自动模式：所有操作将自动执行（创建会话时设定）"
                : `审批策略：${policyLabel}（创建会话时设定）`
            }
            side="top"
          >
            <span
              className="prompt-ghost-text prompt-policy-label"
              data-policy={task.approvalPolicy}
            >
              {task.approvalPolicy === "fullAuto" && (
                <span className="prompt-policy-dot" aria-hidden="true" />
              )}
              {policyLabel}
            </span>
          </Tooltip>
        }
        rightControls={
          <>
            <ProviderUsageRing activeProviderId={task.provider} />
            {provider?.capabilities.setModel && models.length > 0 ? (
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="prompt-ghost-trigger prompt-model-trigger"
                    aria-label="切换模型"
                    disabled={!canSwitchModel}
                  >
                    <span className="prompt-model-name">
                      {providerName} · {modelName}
                    </span>
                    {effortText && (
                      <span className="prompt-model-effort">{effortText}</span>
                    )}
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="end" side="top" sideOffset={8}>
                  <DropdownMenu.Label className="ui-menu-label">
                    {providerName} 模型
                  </DropdownMenu.Label>
                  {models.map((item) => (
                    <DropdownMenu.Item
                      key={item.id}
                      className="ui-menu-item"
                      onSelect={() => void setModel(item.id)}
                    >
                      <span>{item.displayName}</span>
                      {item.id === (model?.id ?? task.model) && (
                        <Check size={14} className="prompt-menu-check" />
                      )}
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Root>
            ) : (
              <Tooltip content="当前会话模型与思考强度" side="top">
                <span className="prompt-ghost-text prompt-model-trigger">
                  <span className="prompt-model-name">
                    {providerName} · {modelName}
                  </span>
                  {effortText && (
                    <span className="prompt-model-effort">{effortText}</span>
                  )}
                </span>
              </Tooltip>
            )}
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
