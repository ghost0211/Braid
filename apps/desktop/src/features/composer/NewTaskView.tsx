import type { ApprovalPolicy, Effort, Workspace } from "@braid/protocol-ts";
import { Folder } from "lucide-react";
import { useRef, useState } from "react";
import {
  Button,
  ProviderDot,
  Select,
  Switch,
  Tooltip,
} from "../../components/ui";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import {
  approvalOptions,
  effortLabels,
  providerLabel,
  providerUnavailable,
  useProviderModels,
} from "./options";
import { PromptEditor } from "./PromptEditor";
import {
  buildPrompt,
  emptyDraft,
  type PromptDraft,
  promptError,
} from "./prompt";

// Enabled in WP-31: git workspaces can run tasks in an isolated worktree.
const worktreeEnabled = true;

function NewTaskForm({
  workspace,
  workspaces,
}: {
  workspace: Workspace;
  workspaces: Workspace[];
}) {
  const providers = useProvidersStore((state) => state.providers);
  const tasks = useTasksStore((state) => state.tasks);
  const settings = useSettingsStore((state) => state.settings);
  const setWorkspace = useWorkspacesStore((state) => state.setActiveWorkspace);
  const draftId = `new:${workspace.id}`;
  const draft = useDraftsStore((state) => state.drafts[draftId] ?? emptyDraft);
  const creating = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [providerId, setProviderId] = useState<string>();
  const [modelId, setModelId] = useState<string>();
  const [effort, setEffort] = useState<Effort>();
  const [approval, setApproval] = useState<ApprovalPolicy>();
  const [worktree, setWorktree] = useState(false);
  const ready = providers.filter(({ status }) => status === "ready");
  const provider =
    [providerId, workspace.defaultProvider, settings.defaultProvider]
      .map((preferred) => ready.find(({ id }) => id === preferred))
      .find(Boolean) ?? ready[0];
  const { models, failed: modelListFailed } = useProviderModels(provider?.id);
  const model =
    models.find(({ id }) => id === modelId) ??
    models.find(({ isDefault }) => isDefault) ??
    models[0];
  const activeEffort =
    effort && model?.efforts.includes(effort) ? effort : null;
  const policy = approval ?? settings.defaultApprovalPolicy;
  const recentIds = new Set([
    workspace.id,
    ...[...tasks]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ workspaceId }) => workspaceId),
    ...workspaces.map(({ id }) => id),
  ]);
  const recent = [...recentIds]
    .flatMap((id) => workspaces.find((workspace) => workspace.id === id) ?? [])
    .slice(0, 3);
  const enterLabel = settings.enterToSend ? "Enter" : "Shift+Enter";

  async function submit(next: PromptDraft, keepOpen: boolean) {
    if (!provider || creating.current) return;
    const initialPrompt = buildPrompt(next);
    if (!initialPrompt.length) return;
    creating.current = true;
    setPending(true);
    setError("");
    const before = useUiStore.getState();
    try {
      const task = await api.taskCreate({
        workspaceId: workspace.id,
        provider: provider.id,
        model: model?.id ?? null,
        effort: activeEffort,
        approvalPolicy: policy,
        useWorktree: worktreeEnabled && workspace.isGit && worktree,
        initialPrompt,
      });
      useTasksStore.getState().upsert(task);
      useDraftsStore.getState().clear(draftId, next);
      const ui = useUiStore.getState();
      if (
        !keepOpen &&
        ui.view === before.view &&
        ui.selectedTaskId === before.selectedTaskId &&
        useWorkspacesStore.getState().activeWorkspaceId === workspace.id
      )
        ui.selectTask(task.id);
    } catch (failure) {
      setError(`无法创建任务。${promptError(failure)}`);
    } finally {
      creating.current = false;
      setPending(false);
    }
  }

  return (
    <section className="new-task-view" aria-labelledby="new-task-heading">
      <h1 id="new-task-heading">要做点什么？</h1>
      {providers.length > 0 && (
        <fieldset className="new-task-providers" aria-label="Provider">
          {providers.map((choice) => {
            const reason = providerUnavailable(choice);
            const label = providerLabel(choice);
            const button = (
              <Button
                key={choice.id}
                variant="ghost"
                className="new-task-provider"
                aria-pressed={choice.id === provider?.id}
                aria-disabled={Boolean(reason) || pending}
                aria-label={reason ? `${label}，${reason}` : label}
                onClick={() => {
                  if (pending || reason || choice.id === provider?.id) return;
                  setProviderId(choice.id);
                  setModelId(undefined);
                  setEffort(undefined);
                }}
              >
                <ProviderDot provider={choice.id} muted={Boolean(reason)} />
                {label}
              </Button>
            );
            return reason ? (
              <Tooltip key={choice.id} content={reason}>
                {button}
              </Tooltip>
            ) : (
              <span key={choice.id}>{button}</span>
            );
          })}
        </fieldset>
      )}
      <div className="new-task-input">
        <PromptEditor
          kind="new"
          label="描述任务"
          placeholder="描述任务，@ 引用文件"
          submitLabel="创建并打开任务"
          workspaceId={workspace.id}
          imageSupport={provider?.capabilities.images === true}
          draft={draft}
          update={(change) => useDraftsStore.getState().update(draftId, change)}
          disabled={!provider}
          readOnly={pending}
          onSubmit={(next, keepOpen) => void submit(next, keepOpen)}
          controls={
            <>
              <Select
                label="工作区"
                value={workspace.id}
                onValueChange={setWorkspace}
                disabled={pending}
                options={workspaces.map(({ id, name }) => ({
                  value: id,
                  label: name,
                }))}
              />
              <Select
                label="模型"
                value={model?.id ?? ""}
                placeholder="默认模型"
                disabled={pending || !models.length}
                options={models.map(({ id, displayName }) => ({
                  value: id,
                  label: displayName,
                }))}
                onValueChange={(value) => {
                  setModelId(value);
                  setEffort(undefined);
                }}
              />
              {Boolean(model?.efforts.length) && (
                <Select
                  label="强度"
                  value={activeEffort ?? "default"}
                  disabled={pending}
                  options={[
                    { value: "default", label: "默认强度" },
                    ...(model?.efforts ?? []).map((value) => ({
                      value,
                      label: `强度 ${effortLabels[value]}`,
                    })),
                  ]}
                  onValueChange={(value) =>
                    setEffort(
                      value === "default" ? undefined : (value as Effort),
                    )
                  }
                />
              )}
              <Select
                label="审批策略"
                value={policy}
                options={approvalOptions}
                disabled={pending}
                onValueChange={(value) => setApproval(value as ApprovalPolicy)}
              />
              {worktreeEnabled && workspace.isGit && (
                <div className="prompt-worktree">
                  <Switch
                    aria-label="独立 worktree"
                    checked={worktree}
                    onCheckedChange={setWorktree}
                    disabled={pending}
                  />{" "}
                  独立 worktree
                </div>
              )}
            </>
          }
        />
        <div className="new-task-shortcuts">
          <span>{enterLabel} 创建并打开</span>
          <span>Ctrl+Enter 创建并继续新建</span>
        </div>
        {(pending || error || !provider || modelListFailed) && (
          <div className="prompt-feedback" role="status">
            {pending
              ? "正在创建任务…"
              : error ||
                (!provider
                  ? "当前没有可用的 Provider。"
                  : "无法加载模型列表，创建时将使用默认模型。")}
          </div>
        )}
      </div>
      {recent.length > 0 && (
        <section className="new-task-recent" aria-label="最近工作区">
          <span>最近</span>
          {recent.map(({ id, name, path }) => (
            <Button
              key={id}
              title={path}
              onClick={() => setWorkspace(id)}
              disabled={pending}
              aria-pressed={id === workspace.id}
            >
              <Folder size={13} /> {name}
            </Button>
          ))}
        </section>
      )}
    </section>
  );
}

/** New task page for the application shell's active workspace. */
export function NewTaskView() {
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const active = useWorkspacesStore((state) => state.activeWorkspaceId);
  const workspace = workspaces.find(({ id }) => id === active) ?? workspaces[0];
  return workspace ? (
    <NewTaskForm
      key={workspace.id}
      workspace={workspace}
      workspaces={workspaces}
    />
  ) : null;
}
