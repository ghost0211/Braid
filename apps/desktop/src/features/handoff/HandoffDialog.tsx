import type {
  ApprovalPolicy,
  Effort,
  HandoffPreview,
  HandoffWorktreeMode,
  Task,
} from "@braid/protocol-ts";
import { ArrowRight, RefreshCw } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Button, Dialog } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import {
  alignEffortForModel,
  approvalOptions,
  effortLabels,
  providerUnavailable,
  useProviderModels,
} from "../composer/options";
import { promptError } from "../composer/prompt";
import {
  parseRemoteProviderId,
  useProviderConfigsStore,
} from "../settings/provider-meta";
import "./handoff.css";

function isActive(task: Task) {
  return (
    task.status === "running" ||
    task.status === "starting" ||
    task.status === "awaitingApproval"
  );
}

/** Previews, edits and sends the first prompt to the receiving task. */
export function HandoffDialog({
  task,
  onClose,
}: {
  task: Task;
  onClose: () => void;
}) {
  const providers = useProvidersStore((state) => state.providers);
  const configs = useProviderConfigsStore((state) => state.configs);
  const workspace = useWorkspacesStore((state) =>
    state.workspaces.find(({ id }) => id === task.workspaceId),
  );
  const sshHostId =
    workspace?.sshHostId ?? parseRemoteProviderId(task.provider)?.hostId;
  const candidates = providers.filter(
    ({ id, status }) =>
      configs[id]?.enabled !== false &&
      (sshHostId
        ? status === "ready" && id.startsWith(`ssh:${sshHostId}:`)
        : !id.startsWith("ssh:")),
  );
  const ready = candidates.filter(({ status }) => status === "ready");
  const [providerId, setProviderId] = useState("");
  const provider =
    ready.find(({ id }) => id === providerId) ??
    ready.find(({ id }) => id !== task.provider) ??
    ready[0];
  const { models, allModels, failed } = useProviderModels(provider?.id);
  const [modelId, setModelId] = useState("");
  const [effort, setEffort] = useState<Effort | null>(null);
  const [policy, setPolicy] = useState<ApprovalPolicy>(task.approvalPolicy);
  const [worktreeMode, setWorktreeMode] =
    useState<HandoffWorktreeMode>("reuse");
  const [preview, setPreview] = useState<HandoffPreview>();
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);

  useEffect(() => {
    let active = true;
    void api.taskHandoffPreview(task.id).then(
      (next) => {
        if (!active) return;
        setPreview(next);
        setTitle((current) =>
          refresh === 0 ? next.title : current || next.title,
        );
        if (!next.canCreateWorktree) setWorktreeMode("reuse");
        setSummary(next.summary);
        setLoading(false);
      },
      (error: unknown) => {
        if (!active) return;
        setError(promptError(error));
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [task.id, refresh]);

  const model =
    models.find(({ id }) => id === modelId) ??
    models.find(({ isDefault }) => isDefault) ??
    models[0];
  const activeEffort =
    effort && model?.efforts.includes(effort) ? effort : null;
  const blocked = isActive(task);
  const allModelsDisabled = allModels.length > 0 && models.length === 0;
  const busy = loading || pending;
  const canSubmit =
    !busy &&
    !blocked &&
    preview &&
    provider &&
    summary.trim() &&
    !allModelsDisabled;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || !provider || submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      const child = await api.taskHandoff({
        sourceTaskId: task.id,
        targetProvider: provider.id,
        title,
        model: model?.id,
        effort: activeEffort,
        approvalPolicy: policy,
        worktreeMode,
        handoffPrompt: summary,
      });
      useTasksStore.getState().upsert(child);
      useUiStore.getState().selectTask(child.id);
      onClose();
    } catch (error) {
      setError(promptError(error));
      setPending(false);
      submitting.current = false;
    }
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <Dialog.Content className="handoff-dialog">
        <Dialog.Title>转交给…</Dialog.Title>
        <Dialog.Description>从「{task.title}」创建接续任务</Dialog.Description>

        <form className="handoff-form" onSubmit={(event) => void submit(event)}>
          <div className="handoff-options">
            <label>
              <span>目标 Provider</span>
              <select
                value={provider?.id ?? ""}
                disabled={pending}
                onChange={(event) => {
                  setProviderId(event.target.value);
                  setModelId("");
                  setEffort(null);
                }}
              >
                {!provider && <option value="">无可用 Provider</option>}
                {candidates.map((item) => (
                  <option
                    key={item.id}
                    value={item.id}
                    disabled={item.status !== "ready"}
                  >
                    {item.displayName}
                    {item.status !== "ready"
                      ? ` · ${providerUnavailable(item)}`
                      : ""}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>模型</span>
              <select
                value={model?.id ?? ""}
                disabled={pending || models.length === 0}
                onChange={(event) => {
                  const next = models.find(
                    ({ id }) => id === event.target.value,
                  );
                  setModelId(event.target.value);
                  setEffort(alignEffortForModel(activeEffort, next));
                }}
              >
                {!model && (
                  <option value="">
                    {allModelsDisabled ? "已停用全部模型" : "Provider 默认模型"}
                  </option>
                )}
                {models.map(({ id, displayName }) => (
                  <option key={id} value={id}>
                    {displayName}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>思考档位</span>
              <select
                value={activeEffort ?? ""}
                disabled={pending || !model?.efforts.length}
                onChange={(event) =>
                  setEffort((event.target.value as Effort) || null)
                }
              >
                <option value="">默认</option>
                {model?.efforts.map((value) => (
                  <option key={value} value={value}>
                    {effortLabels[value]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>权限策略</span>
              <select
                value={policy}
                disabled={pending}
                onChange={(event) =>
                  setPolicy(event.target.value as ApprovalPolicy)
                }
              >
                {approvalOptions.map(({ value, label }) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {failed && (
            <p className="handoff-hint">
              模型列表暂不可用，将使用 Provider 默认模型。
            </p>
          )}
          {allModelsDisabled && (
            <p className="handoff-hint">
              请在设置中启用模型，或切换目标 Provider。
            </p>
          )}

          <div className="handoff-options handoff-options-wide">
            <label>
              <span>新任务标题</span>
              <input
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                disabled={(loading && !preview) || pending}
              />
            </label>
            {!isScratchWorkspace(task.workspaceId) && preview && (
              <label>
                <span>工作目录</span>
                <select
                  value={worktreeMode}
                  disabled={pending || !preview.canCreateWorktree}
                  onChange={(event) =>
                    setWorktreeMode(event.target.value as HandoffWorktreeMode)
                  }
                >
                  <option value="reuse">
                    {preview.hasWorktree ? "复用当前 Worktree" : "复用当前目录"}
                  </option>
                  {preview.canCreateWorktree && (
                    <option value="newWorktree">新建独立 Worktree</option>
                  )}
                </select>
              </label>
            )}
          </div>
          {worktreeMode === "newWorktree" && (
            <p className="handoff-hint">
              从当前提交创建分支，并复制 Git 可见的改动。
            </p>
          )}

          <div className="handoff-summary-label">
            <label htmlFor="handoff-summary">交接说明</label>
            <Button
              type="button"
              disabled={busy}
              onClick={() => {
                setLoading(true);
                setError("");
                setRefresh((value) => value + 1);
              }}
            >
              <RefreshCw size={13} aria-hidden="true" />
              重新生成
            </Button>
          </div>
          <textarea
            id="handoff-summary"
            value={summary}
            disabled={busy}
            onChange={(event) => setSummary(event.target.value)}
            placeholder={
              loading ? "正在生成交接说明…" : "填写给接续任务的首条消息"
            }
            rows={11}
          />
          {loading && (
            <div role="status" className="handoff-hint">
              正在生成交接说明…
            </div>
          )}
          {blocked && (
            <div role="status" className="handoff-hint">
              请先停止当前轮次或等待其结束，再转交任务。
            </div>
          )}
          {error && (
            <div role="alert" className="handoff-error">
              {error}
            </div>
          )}
          <div className="dialog-actions">
            <Button type="button" disabled={pending} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={!canSubmit}>
              {pending ? "正在转交…" : "转交并打开"}
              <ArrowRight size={14} aria-hidden="true" />
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
