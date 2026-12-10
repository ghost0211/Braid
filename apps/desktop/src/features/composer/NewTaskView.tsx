import type { ApprovalPolicy, Effort } from "@braid/protocol-ts";
import {
  Check,
  Columns2,
  Folder,
  FolderPlus,
  MessageSquare,
  Server,
} from "lucide-react";
import { useRef, useState } from "react";
import { addWorkspace, reportError } from "../../app/actions";
import { DropdownMenu, Switch, Tooltip } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { useProviderConfigsStore } from "../settings/provider-meta";
import "../compare/compare.css";
import { ContextWindowRing } from "../usage/ContextWindowRing";
import { BranchPicker } from "./BranchPicker";
import { ModelEffortPicker } from "./ModelEffortPicker";
import {
  alignEffortForModel,
  approvalLabels,
  approvalOptions,
  useProviderCommands,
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

const NEW_TASK_HISTORY_KEY = "braid:new-task-prompt-history";
const MAX_NEW_TASK_HISTORY = 30;

function loadNewTaskHistory(): string[] {
  try {
    const raw = localStorage.getItem(NEW_TASK_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(-MAX_NEW_TASK_HISTORY);
  } catch {
    return [];
  }
}

function recordNewTaskHistory(
  prev: readonly string[],
  prompt: string,
): string[] {
  const trimmed = prompt.trim();
  if (!trimmed) return [...prev];
  const next = prev
    .filter((entry) => entry !== trimmed)
    .concat(trimmed)
    .slice(-MAX_NEW_TASK_HISTORY);
  try {
    localStorage.setItem(NEW_TASK_HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or disabled storage errors.
  }
  return next;
}

/** Codex-style minimalist New Chat view supporting both project-free and project-bound sessions. */
export function NewTaskView() {
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const setActiveWorkspace = useWorkspacesStore(
    (state) => state.setActiveWorkspace,
  );
  const selectedWorkspaceId = useUiStore((state) => state.newTaskWorkspaceId);
  const setNewTaskWorkspaceId = useUiStore(
    (state) => state.setNewTaskWorkspaceId,
  );
  const allProviders = useProvidersStore((state) => state.providers);
  const providerConfigs = useProviderConfigsStore((state) => state.configs);
  const hosts = useSshHostsStore((state) => state.hosts);
  const settings = useSettingsStore((state) => state.settings);

  const workspace =
    workspaces.find(({ id }) => id === selectedWorkspaceId) ?? null;
  const sshHostId = workspace?.sshHostId;
  const sshHost = hosts.find(({ id }) => id === sshHostId);
  const providers = allProviders.filter(({ id, status }) =>
    sshHostId
      ? sshHost?.enabled &&
        status === "ready" &&
        id.startsWith(`ssh:${sshHostId}:`)
      : !id.startsWith("ssh:") && providerConfigs[id]?.enabled !== false,
  );
  const draftId = `new:${workspace?.id ?? SCRATCH_WORKSPACE_ID}`;
  const draft = useDraftsStore((state) => state.drafts[draftId] ?? emptyDraft);

  const creating = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [providerId, setProviderId] = useState<string>();
  const [modelId, setModelId] = useState<string>();
  const [effort, setEffort] = useState<Effort | null>();
  const [approval, setApproval] = useState<ApprovalPolicy>();
  const [worktreeOverride, setWorktreeOverride] = useState<{
    workspaceId: string;
    value: boolean;
  } | null>(null);
  const [baseBranch, setBaseBranch] = useState<string | null>(null);
  const [recentPrompts, setRecentPrompts] = useState<string[]>(() =>
    loadNewTaskHistory(),
  );
  const [optionsWorkspaceId, setOptionsWorkspaceId] =
    useState(selectedWorkspaceId);

  function resetProjectOptions() {
    setWorktreeOverride(null);
    setProviderId(undefined);
    setModelId(undefined);
    setEffort(undefined);
    setApproval(undefined);
    setBaseBranch(null);
  }

  if (optionsWorkspaceId !== selectedWorkspaceId) {
    setOptionsWorkspaceId(selectedWorkspaceId);
    resetProjectOptions();
  }

  const canUseWorktree = Boolean(worktreeEnabled && workspace?.isGit);
  const worktree = canUseWorktree
    ? worktreeOverride !== null &&
      worktreeOverride.workspaceId === workspace?.id
      ? worktreeOverride.value
      : (workspace?.defaultUseWorktree ?? settings.defaultUseWorktree)
    : false;

  const ready = providers.filter(({ status }) => status === "ready");
  const provider =
    [providerId, workspace?.defaultProvider, settings.defaultProvider]
      .map((preferred) => ready.find(({ id }) => id === preferred))
      .find(Boolean) ?? ready[0];
  const { models, failed: modelListFailed } = useProviderModels(provider?.id);
  const { commands, pending: commandsPending } = useProviderCommands(
    provider?.id,
    workspace?.id ?? null,
  );
  const workspaceModel =
    workspace?.defaultModel &&
    (!workspace.defaultProvider || provider?.id === workspace.defaultProvider)
      ? models.find(({ id }) => id === workspace.defaultModel)
      : undefined;
  const globalModel =
    settings.defaultModel &&
    (!settings.defaultProvider || provider?.id === settings.defaultProvider)
      ? models.find(({ id }) => id === settings.defaultModel)
      : undefined;
  const model =
    models.find(({ id }) => id === modelId) ??
    workspaceModel ??
    globalModel ??
    models.find(({ isDefault }) => isDefault) ??
    models[0];
  const activeEffort = alignEffortForModel(
    effort !== undefined
      ? effort
      : (workspace?.defaultEffort ?? settings.defaultEffort),
    model,
  );
  const policy =
    approval ??
    workspace?.defaultApprovalPolicy ??
    settings.defaultApprovalPolicy;
  const enterLabel = settings.enterToSend ? "Enter" : "Shift+Enter";

  function selectProject(id: string | null) {
    setNewTaskWorkspaceId(id);
    if (id) {
      setActiveWorkspace(id);
    }
    if (id === selectedWorkspaceId) resetProjectOptions();
  }

  function handleSelectProvider(nextProviderId: string) {
    setProviderId(nextProviderId);
    setModelId(undefined);
    setEffort(undefined);
  }

  async function submit(next: PromptDraft, keepOpen: boolean) {
    if (!provider || creating.current) return;
    const initialPrompt = buildPrompt(next);
    if (!initialPrompt.length) return;
    creating.current = true;
    setPending(true);
    setError("");
    const before = useUiStore.getState();
    const targetWorkspaceId = workspace?.id ?? "";
    try {
      const useWorktree = Boolean(
        worktreeEnabled && workspace?.isGit && worktree,
      );
      const task = await api.taskCreate({
        workspaceId: targetWorkspaceId,
        provider: provider.id,
        model: model?.id ?? null,
        effort: activeEffort,
        approvalPolicy: policy,
        useWorktree,
        baseBranch: useWorktree ? baseBranch : null,
        initialPrompt,
      });
      useTasksStore.getState().upsert(task);
      useDraftsStore.getState().clear(draftId, next);
      if (next.text.trim()) {
        setRecentPrompts((prev) => recordNewTaskHistory(prev, next.text));
      }
      const ui = useUiStore.getState();
      if (
        !keepOpen &&
        ui.view === before.view &&
        ui.selectedTaskId === before.selectedTaskId &&
        ui.newTaskWorkspaceId === before.newTaskWorkspaceId
      )
        ui.selectTask(task.id);
    } catch (failure) {
      setError(`无法创建任务。${promptError(failure)}`);
    } finally {
      creating.current = false;
      setPending(false);
    }
  }

  const selectableWorkspaces = workspaces.filter(
    (ws) => !ws.archived || ws.id === workspace?.id,
  );
  const policyLabel = approvalLabels[policy];

  return (
    <section className="new-task-view" aria-labelledby="new-task-heading">
      <h1 id="new-task-heading">要做点什么？</h1>
      <div className="new-task-input">
        <PromptEditor
          kind="new"
          label="描述任务"
          placeholder={
            workspace
              ? `在 ${workspace.name} 中工作，@ 引用文件，/ 使用命令`
              : "输入任何问题，/ 使用命令"
          }
          submitLabel="创建并打开任务"
          sending={pending}
          workspaceId={workspace?.id ?? null}
          imageSupport={provider?.capabilities.images === true}
          commands={commands}
          commandsPending={commandsPending}
          history={recentPrompts}
          historyKey={draftId}
          draft={draft}
          update={(change) => useDraftsStore.getState().update(draftId, change)}
          disabled={!provider}
          readOnly={pending}
          onSubmit={(next, keepOpen) => void submit(next, keepOpen)}
          leftControls={
            <>
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="prompt-ghost-trigger prompt-policy-label"
                    data-policy={policy}
                    aria-label="审批策略"
                    disabled={pending}
                  >
                    {policy === "fullAuto" && (
                      <span className="prompt-policy-dot" aria-hidden="true" />
                    )}
                    {policyLabel}
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="start" side="top" sideOffset={8}>
                  <DropdownMenu.Label className="ui-menu-label">
                    审批策略
                  </DropdownMenu.Label>
                  {approvalOptions.map((option) => (
                    <DropdownMenu.Item
                      key={option.value}
                      className="ui-menu-item"
                      data-danger={option.value === "fullAuto" || undefined}
                      onSelect={() => setApproval(option.value)}
                    >
                      <span>{option.label}</span>
                      {option.value === policy && (
                        <Check size={14} className="prompt-menu-check" />
                      )}
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Root>

              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="prompt-ghost-trigger prompt-project-trigger"
                    aria-label="选择项目"
                    disabled={pending}
                  >
                    {sshHostId ? (
                      <Server size={14} aria-hidden="true" />
                    ) : workspace ? (
                      <Folder size={13} aria-hidden="true" />
                    ) : (
                      <MessageSquare size={13} aria-hidden="true" />
                    )}
                    <span>{workspace ? workspace.name : "无项目"}</span>
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="start" side="top" sideOffset={8}>
                  <DropdownMenu.Item
                    className="ui-menu-item"
                    onSelect={() => selectProject(null)}
                  >
                    <MessageSquare size={14} />
                    <span>无项目（自由聊天）</span>
                    {workspace === null && (
                      <Check size={14} className="prompt-menu-check" />
                    )}
                  </DropdownMenu.Item>
                  {selectableWorkspaces.length > 0 && (
                    <>
                      <DropdownMenu.Separator className="ui-menu-separator" />
                      <DropdownMenu.Label className="ui-menu-label">
                        项目目录
                      </DropdownMenu.Label>
                      {selectableWorkspaces.map((ws) => (
                        <DropdownMenu.Item
                          key={ws.id}
                          className="ui-menu-item"
                          title={ws.path}
                          onSelect={() => selectProject(ws.id)}
                        >
                          {ws.sshHostId ? (
                            <Server size={14} />
                          ) : (
                            <Folder size={14} />
                          )}
                          <span>{ws.name}</span>
                          {workspace?.id === ws.id && (
                            <Check size={14} className="prompt-menu-check" />
                          )}
                        </DropdownMenu.Item>
                      ))}
                    </>
                  )}
                  <DropdownMenu.Separator className="ui-menu-separator" />
                  <DropdownMenu.Item
                    className="ui-menu-item"
                    onSelect={() => {
                      void addWorkspace().catch(reportError);
                    }}
                  >
                    <FolderPlus size={14} />
                    添加项目目录…
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Root>

              {workspace?.isGit && (
                <BranchPicker
                  workspace={workspace}
                  worktree={worktree}
                  baseBranch={baseBranch}
                  onBaseBranchChange={setBaseBranch}
                  disabled={pending}
                />
              )}

              {worktreeEnabled && workspace?.isGit && (
                <Tooltip
                  content="为新任务创建独立 Git Worktree。使用左侧分支选择器指定基线分支。"
                  side="top"
                >
                  <div className="prompt-worktree">
                    <Switch
                      aria-label="独立 worktree"
                      checked={worktree}
                      onCheckedChange={(checked) => {
                        if (workspace) {
                          setWorktreeOverride({
                            workspaceId: workspace.id,
                            value: checked,
                          });
                        }
                        if (!checked) setBaseBranch(null);
                      }}
                      disabled={pending}
                    />
                    <span>Worktree</span>
                  </div>
                </Tooltip>
              )}
            </>
          }
          rightControls={
            <>
              <ContextWindowRing />
              <ModelEffortPicker
                providers={providers}
                provider={provider}
                models={models}
                selectedModelId={model?.id}
                selectedEffort={activeEffort}
                disabled={pending}
                allowProviderSwitch
                canSwitchModel
                triggerAriaLabel="选择 Provider 与模型"
                onSelectProvider={handleSelectProvider}
                onSelectModel={(nextModel) => setModelId(nextModel.id)}
                onSelectEffort={setEffort}
              />
            </>
          }
        />
        <div className="new-task-shortcuts">
          <span>{enterLabel} 发送</span>
          <span>·</span>
          <span>Ctrl+Enter 创建并继续新建</span>
          <span>·</span>
          <button
            type="button"
            className="new-task-compare-btn"
            disabled={pending}
            onClick={() =>
              useUiStore.getState().openNewCompare({
                workspaceId: workspace?.id ?? null,
                prompt: draft.text,
              })
            }
          >
            <Columns2 size={13} aria-hidden="true" />
            <span>多 Agent 对比</span>
          </button>
        </div>
        {(pending || error || !provider || modelListFailed) && (
          <div className="prompt-feedback" role="status">
            {pending
              ? "正在创建会话…"
              : error ||
                (!provider
                  ? sshHostId
                    ? "此 SSH 主机暂无可用 Agent，请在设置中检查连接与登录状态。"
                    : "当前没有可用的 Provider。"
                  : "无法加载模型列表，创建时将使用默认模型。")}
          </div>
        )}
      </div>
    </section>
  );
}
