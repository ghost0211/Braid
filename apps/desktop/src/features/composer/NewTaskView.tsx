import type { ApprovalPolicy, Effort } from "@braid/protocol-ts";
import { Check, Folder, FolderPlus, MessageSquare } from "lucide-react";
import { useRef, useState } from "react";
import { addWorkspace, reportError } from "../../app/actions";
import {
  DropdownMenu,
  Popover,
  ProviderDot,
  Switch,
  Tooltip,
} from "../../components/ui";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { ProviderUsageRing } from "../usage/ProviderUsageIndicator";
import {
  approvalLabels,
  approvalOptions,
  effortLabels,
  effortShortLabels,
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
  const providers = useProvidersStore((state) => state.providers);
  const settings = useSettingsStore((state) => state.settings);

  const workspace =
    workspaces.find(({ id }) => id === selectedWorkspaceId) ?? null;
  const draftId = `new:${workspace?.id ?? SCRATCH_WORKSPACE_ID}`;
  const draft = useDraftsStore((state) => state.drafts[draftId] ?? emptyDraft);

  const creating = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [providerId, setProviderId] = useState<string>();
  const [modelId, setModelId] = useState<string>();
  const [effort, setEffort] = useState<Effort>();
  const [approval, setApproval] = useState<ApprovalPolicy>();
  const [worktree, setWorktree] = useState(false);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);

  const ready = providers.filter(({ status }) => status === "ready");
  const provider =
    [providerId, workspace?.defaultProvider, settings.defaultProvider]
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
  const enterLabel = settings.enterToSend ? "Enter" : "Shift+Enter";

  function selectProject(id: string | null) {
    setNewTaskWorkspaceId(id);
    if (id) {
      setActiveWorkspace(id);
    } else {
      setWorktree(false);
    }
    setProviderId(undefined);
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
      const task = await api.taskCreate({
        workspaceId: targetWorkspaceId,
        provider: provider.id,
        model: model?.id ?? null,
        effort: activeEffort,
        approvalPolicy: policy,
        useWorktree: Boolean(worktreeEnabled && workspace?.isGit && worktree),
        initialPrompt,
      });
      useTasksStore.getState().upsert(task);
      useDraftsStore.getState().clear(draftId, next);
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

  const providerName = provider ? providerLabel(provider) : "未就绪";
  const modelName = model?.displayName ?? "默认模型";
  const effortText = activeEffort ? effortShortLabels[activeEffort] : null;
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
              ? `在 ${workspace.name} 中工作，@ 引用文件`
              : "输入任何问题，直接开始自由对话"
          }
          submitLabel="创建并打开任务"
          workspaceId={workspace?.id ?? null}
          imageSupport={provider?.capabilities.images === true}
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
                    {workspace ? (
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
                  {workspaces.length > 0 && (
                    <>
                      <DropdownMenu.Separator className="ui-menu-separator" />
                      <DropdownMenu.Label className="ui-menu-label">
                        项目目录
                      </DropdownMenu.Label>
                      {workspaces.map((ws) => (
                        <DropdownMenu.Item
                          key={ws.id}
                          className="ui-menu-item"
                          title={ws.path}
                          onSelect={() => selectProject(ws.id)}
                        >
                          <Folder size={14} />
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

              {worktreeEnabled && workspace?.isGit && (
                <div className="prompt-worktree">
                  <Switch
                    aria-label="独立 worktree"
                    checked={worktree}
                    onCheckedChange={setWorktree}
                    disabled={pending}
                  />
                  <span>Worktree</span>
                </div>
              )}
            </>
          }
          rightControls={
            <>
              <ProviderUsageRing activeProviderId={provider?.id} />
              <Popover.Root
                open={modelPopoverOpen}
                onOpenChange={setModelPopoverOpen}
              >
                <Popover.Trigger asChild>
                  <button
                    type="button"
                    className="prompt-ghost-trigger prompt-model-trigger"
                    aria-label="选择 Provider 与模型"
                    disabled={pending || providers.length === 0}
                  >
                    <span className="prompt-model-name">
                      {providerName} · {modelName}
                    </span>
                    {effortText && (
                      <span className="prompt-model-effort">{effortText}</span>
                    )}
                  </button>
                </Popover.Trigger>
                <Popover.Content
                  align="end"
                  side="top"
                  sideOffset={8}
                  className="composer-model-popover"
                >
                  <div className="composer-model-section">
                    <div className="composer-model-section-title">Provider</div>
                    <div className="composer-provider-list">
                      {providers.map((choice) => {
                        const reason = providerUnavailable(choice);
                        const label = providerLabel(choice);
                        const active = choice.id === provider?.id;
                        const btn = (
                          <button
                            type="button"
                            key={choice.id}
                            className="composer-model-option"
                            aria-pressed={active}
                            aria-disabled={Boolean(reason) || pending}
                            aria-label={reason ? `${label}，${reason}` : label}
                            onClick={() => {
                              if (pending || reason || active) return;
                              setProviderId(choice.id);
                              setModelId(undefined);
                              setEffort(undefined);
                            }}
                          >
                            <ProviderDot
                              provider={choice.id}
                              muted={Boolean(reason)}
                            />
                            <span>{label}</span>
                            {reason ? (
                              <small className="composer-option-muted">
                                {choice.status === "notLoggedIn"
                                  ? "未登录"
                                  : choice.status === "notInstalled"
                                    ? "未安装"
                                    : "不可用"}
                              </small>
                            ) : (
                              active && (
                                <Check
                                  size={13}
                                  className="prompt-menu-check"
                                />
                              )
                            )}
                          </button>
                        );
                        return reason ? (
                          <Tooltip key={choice.id} content={reason} side="left">
                            {btn}
                          </Tooltip>
                        ) : (
                          btn
                        );
                      })}
                    </div>
                  </div>

                  {models.length > 0 && (
                    <div className="composer-model-section">
                      <div className="composer-model-section-title">模型</div>
                      <div className="composer-model-list">
                        {models.map((item) => {
                          const active = item.id === model?.id;
                          return (
                            <button
                              type="button"
                              key={item.id}
                              className="composer-model-option"
                              aria-pressed={active}
                              onClick={() => {
                                setModelId(item.id);
                                setEffort(undefined);
                              }}
                            >
                              <span>{item.displayName}</span>
                              {active && (
                                <Check
                                  size={13}
                                  className="prompt-menu-check"
                                />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {Boolean(model?.efforts.length) && (
                    <div className="composer-model-section">
                      <div className="composer-model-section-title">
                        思考强度
                      </div>
                      <div className="composer-effort-pills">
                        <button
                          type="button"
                          className="composer-effort-pill"
                          aria-pressed={activeEffort === null}
                          onClick={() => setEffort(undefined)}
                        >
                          默认
                        </button>
                        {(model?.efforts ?? []).map((value) => (
                          <button
                            type="button"
                            key={value}
                            className="composer-effort-pill"
                            aria-pressed={activeEffort === value}
                            onClick={() => setEffort(value)}
                          >
                            {effortLabels[value]}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </Popover.Content>
              </Popover.Root>
            </>
          }
        />
        <div className="new-task-shortcuts">
          <span>{enterLabel} 发送</span>
          <span>·</span>
          <span>Ctrl+Enter 创建并继续新建</span>
        </div>
        {(pending || error || !provider || modelListFailed) && (
          <div className="prompt-feedback" role="status">
            {pending
              ? "正在创建会话…"
              : error ||
                (!provider
                  ? "当前没有可用的 Provider。"
                  : "无法加载模型列表，创建时将使用默认模型。")}
          </div>
        )}
      </div>
    </section>
  );
}
