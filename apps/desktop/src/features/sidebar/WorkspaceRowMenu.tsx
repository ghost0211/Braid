import type {
  ApprovalPolicy,
  Effort,
  Workspace,
  WorkspacePatch,
} from "@braid/protocol-ts";
import {
  Archive,
  ArchiveRestore,
  Copy,
  Ellipsis,
  ExternalLink,
  Folder,
  FolderOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Server,
  Terminal,
  Trash2,
} from "lucide-react";
import { type MouseEvent, useState } from "react";
import { newTask, reportError } from "../../app/actions";
import {
  Button,
  ContextMenu,
  Dialog,
  DropdownMenu,
  IconButton,
  Input,
  toast,
} from "../../components/ui";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import {
  alignEffortForModel,
  effortLabels,
  useProviderModels,
} from "../composer/options";
import { useProviderConfigsStore } from "../settings/provider-meta";
import type { BulkMenuAction } from "./multi-select";
import { BulkContextItems } from "./TaskRow";

const allEfforts = Object.keys(effortLabels) as Effort[];

const workspaceApprovalOptions: readonly {
  value: ApprovalPolicy;
  label: string;
}[] = [
  { value: "ask", label: "每次询问" },
  { value: "autoEdit", label: "自动接受编辑" },
  { value: "fullAuto", label: "全自动" },
];

interface WorkspaceRowMenuProps {
  workspace: Workspace;
  expanded: boolean;
  hostName?: string;
  onToggle: (event: MouseEvent<HTMLButtonElement>) => void;
  bulkActions?: readonly BulkMenuAction[];
}

/** Drops tasks and selection belonging to projects the backend has removed. */
export function forgetRemovedWorkspaceTasks(ids: ReadonlySet<string>) {
  const remaining = useTasksStore
    .getState()
    .tasks.filter((task) => !ids.has(task.workspaceId));
  useTasksStore.setState({ tasks: remaining });
  const ui = useUiStore.getState();
  if (ui.newTaskWorkspaceId && ids.has(ui.newTaskWorkspaceId)) {
    ui.setNewTaskWorkspaceId(null);
  }
  if (
    ui.selectedTaskId &&
    !remaining.some((task) => task.id === ui.selectedTaskId)
  ) {
    useUiStore.setState({ selectedTaskId: null });
    if (ui.view === "main" || ui.view === "review") ui.openNewTask(null);
  }
}

type MenuAction =
  | { kind: "separator"; key: string }
  | {
      kind: "item";
      label: string;
      icon: typeof Plus;
      run: () => void;
      danger?: boolean;
    };

/**
 * Sidebar project row with shared right-click ContextMenu and hover `...` DropdownMenu,
 * plus lightweight dialogs for editing workspace metadata and confirming removal.
 */
export function WorkspaceRowMenu({
  workspace,
  expanded,
  hostName,
  onToggle,
  bulkActions,
}: WorkspaceRowMenuProps) {
  const [dialog, setDialog] = useState<"edit" | "remove" | null>(null);
  const [name, setName] = useState(workspace.name);
  const [defaultProvider, setDefaultProvider] = useState(
    workspace.defaultProvider ?? "",
  );
  const [defaultModel, setDefaultModel] = useState(
    workspace.defaultModel ?? "",
  );
  const [defaultEffort, setDefaultEffort] = useState<Effort | "">(
    workspace.defaultEffort ?? "",
  );
  const [defaultApprovalPolicy, setDefaultApprovalPolicy] = useState<
    ApprovalPolicy | ""
  >(workspace.defaultApprovalPolicy ?? "");
  const [defaultUseWorktree, setDefaultUseWorktree] = useState<
    "" | "true" | "false"
  >(
    workspace.defaultUseWorktree === true
      ? "true"
      : workspace.defaultUseWorktree === false
        ? "false"
        : "",
  );
  const [busy, setBusy] = useState(false);

  const updateWorkspace = useWorkspacesStore((state) => state.update);
  const removeWorkspace = useWorkspacesStore((state) => state.remove);
  const providers = useProvidersStore((state) => state.providers);
  const providerConfigs = useProviderConfigsStore((state) => state.configs);
  const settings = useSettingsStore((state) => state.settings);
  const tasks = useTasksStore((state) => state.tasks);

  const isRemote = Boolean(workspace.sshHostId);
  const FolderIcon = expanded ? FolderOpen : Folder;
  const activeTaskCount = tasks.filter(
    (task) =>
      task.workspaceId === workspace.id &&
      (task.status === "starting" ||
        task.status === "running" ||
        task.status === "awaitingApproval"),
  ).length;

  const eligibleProviders = providers.filter((provider) =>
    workspace.sshHostId
      ? provider.id.startsWith(`ssh:${workspace.sshHostId}:`)
      : !provider.id.startsWith("ssh:") &&
        providerConfigs[provider.id]?.enabled !== false,
  );
  const hasSavedProviderOption =
    !defaultProvider ||
    eligibleProviders.some((provider) => provider.id === defaultProvider);

  const fallbackGlobalProvider =
    !isRemote &&
    settings.defaultProvider &&
    eligibleProviders.some((p) => p.id === settings.defaultProvider)
      ? settings.defaultProvider
      : "";
  const effectiveProviderId = defaultProvider || fallbackGlobalProvider;
  const { models } = useProviderModels(
    dialog === "edit" && effectiveProviderId ? effectiveProviderId : undefined,
  );
  const selectedModel = models.find((m) => m.id === defaultModel);
  const hasSavedModelOption =
    !defaultModel || models.some((m) => m.id === defaultModel);
  const effortDisabled = Boolean(
    selectedModel && selectedModel.efforts.length === 0,
  );
  const availableEfforts = selectedModel ? selectedModel.efforts : allEfforts;
  const effectiveEffortValue: Effort | "" = effortDisabled
    ? ""
    : selectedModel && defaultEffort
      ? (alignEffortForModel(defaultEffort, selectedModel) ?? "")
      : defaultEffort;

  function openEditDialog() {
    setName(workspace.name);
    setDefaultProvider(workspace.defaultProvider ?? "");
    setDefaultModel(workspace.defaultModel ?? "");
    setDefaultEffort(workspace.defaultEffort ?? "");
    setDefaultApprovalPolicy(workspace.defaultApprovalPolicy ?? "");
    setDefaultUseWorktree(
      workspace.defaultUseWorktree === true
        ? "true"
        : workspace.defaultUseWorktree === false
          ? "false"
          : "",
    );
    setDialog("edit");
  }

  function handleProviderChange(nextProvider: string) {
    setDefaultProvider(nextProvider);
    setDefaultModel("");
  }

  function handleModelChange(nextModelId: string) {
    setDefaultModel(nextModelId);
    const nextModel = models.find((m) => m.id === nextModelId);
    if (!nextModel) return;
    if (nextModel.efforts.length === 0) {
      setDefaultEffort("");
    } else if (defaultEffort) {
      setDefaultEffort(alignEffortForModel(defaultEffort, nextModel) ?? "");
    }
  }

  async function copyRemotePath() {
    try {
      await navigator.clipboard.writeText(workspace.path);
      toast("已复制远端路径");
    } catch (error) {
      reportError(error);
    }
  }

  const menuActions: MenuAction[] = [
    {
      kind: "item",
      label: "新建任务",
      icon: Plus,
      run: () => newTask(workspace.id),
    },
    {
      kind: "item",
      label: workspace.pinned ? "取消置顶" : "置顶项目",
      icon: workspace.pinned ? PinOff : Pin,
      run: () => {
        void updateWorkspace(workspace.id, { pinned: !workspace.pinned }).catch(
          reportError,
        );
      },
    },
    {
      kind: "item",
      label: "编辑项目…",
      icon: Pencil,
      run: openEditDialog,
    },
    { kind: "separator", key: "sep-open" },
    ...(isRemote
      ? [
          {
            kind: "item" as const,
            label: "复制远端路径",
            icon: Copy,
            run: () => {
              void copyRemotePath();
            },
          },
        ]
      : [
          {
            kind: "item" as const,
            label: "在资源管理器中打开",
            icon: FolderOpen,
            run: () => {
              void api
                .workspaceOpenExternal(workspace.id, "explorer")
                .catch(reportError);
            },
          },
          {
            kind: "item" as const,
            label: "在外部编辑器中打开",
            icon: ExternalLink,
            run: () => {
              void api
                .workspaceOpenExternal(workspace.id, "editor")
                .catch(reportError);
            },
          },
          {
            kind: "item" as const,
            label: "在终端中打开",
            icon: Terminal,
            run: () => {
              void api
                .workspaceOpenExternal(workspace.id, "terminal")
                .catch(reportError);
            },
          },
        ]),
    { kind: "separator", key: "sep-archive" },
    {
      kind: "item",
      label: workspace.archived ? "取消归档" : "归档项目",
      icon: workspace.archived ? ArchiveRestore : Archive,
      run: () => {
        void updateWorkspace(workspace.id, {
          archived: !workspace.archived,
        }).catch(reportError);
      },
    },
    { kind: "separator", key: "sep-remove" },
    {
      kind: "item",
      label: "移除项目",
      icon: Trash2,
      danger: true,
      run: () => setDialog("remove"),
    },
  ];

  async function submitEdit() {
    const trimmed = name.trim();
    if (busy || !trimmed) return;
    setBusy(true);
    try {
      const patch: WorkspacePatch = {
        name: trimmed,
        defaultProvider: defaultProvider || null,
        defaultModel: effectiveProviderId ? defaultModel || null : null,
        defaultEffort: effortDisabled ? null : effectiveEffortValue || null,
        defaultApprovalPolicy: defaultApprovalPolicy || null,
        defaultUseWorktree: workspace.isGit
          ? defaultUseWorktree === "true"
            ? true
            : defaultUseWorktree === "false"
              ? false
              : null
          : null,
      };
      await updateWorkspace(workspace.id, patch);
      setDialog(null);
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  async function submitRemove() {
    if (busy) return;
    setBusy(true);
    try {
      await removeWorkspace(workspace.id);
      forgetRemovedWorkspaceTasks(new Set([workspace.id]));
      setDialog(null);
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  function renderDropdownItems() {
    return menuActions.map((entry) =>
      entry.kind === "separator" ? (
        <DropdownMenu.Separator key={entry.key} className="ui-menu-separator" />
      ) : (
        <DropdownMenu.Item
          key={entry.label}
          className="ui-menu-item"
          data-danger={entry.danger}
          onSelect={entry.run}
        >
          <entry.icon size={14} aria-hidden="true" />
          <span>{entry.label}</span>
        </DropdownMenu.Item>
      ),
    );
  }

  function renderContextItems() {
    return menuActions.map((entry) =>
      entry.kind === "separator" ? (
        <ContextMenu.Separator key={entry.key} className="ui-menu-separator" />
      ) : (
        <ContextMenu.Item
          key={entry.label}
          className="ui-menu-item"
          data-danger={entry.danger}
          onSelect={entry.run}
        >
          <entry.icon size={14} aria-hidden="true" />
          <span>{entry.label}</span>
        </ContextMenu.Item>
      ),
    );
  }

  return (
    <>
      <ContextMenu.Root>
        <ContextMenu.Trigger asChild>
          <div
            className="sidebar-project-row"
            data-pinned={workspace.pinned || undefined}
            data-archived={workspace.archived || undefined}
            data-bulk-selected={Boolean(bulkActions) || undefined}
            data-workspace-id={workspace.id}
          >
            <button
              type="button"
              className="sidebar-project-toggle"
              aria-expanded={expanded}
              aria-pressed={bulkActions ? true : undefined}
              title={
                workspace.sshHostId
                  ? `${hostName} · ${workspace.path}`
                  : workspace.path
              }
              onClick={onToggle}
            >
              <FolderIcon size={14} aria-hidden="true" />
              <span className="sidebar-project-name">{workspace.name}</span>
              {workspace.pinned && (
                <Pin
                  size={11}
                  className="sidebar-pin-icon"
                  role="img"
                  aria-label="已置顶"
                />
              )}
              {workspace.sshHostId && (
                <Server
                  size={12}
                  className="sidebar-ssh-icon"
                  role="img"
                  aria-label={`SSH · ${hostName}`}
                />
              )}
              {workspace.archived && (
                <span className="sidebar-archived-tag">已归档</span>
              )}
            </button>
            <div className="sidebar-project-actions">
              <DropdownMenu.Root modal={false}>
                <DropdownMenu.Trigger asChild>
                  <IconButton
                    label={`${workspace.name} 更多操作`}
                    className="sidebar-project-action"
                  >
                    <Ellipsis size={14} />
                  </IconButton>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="end">
                  {renderDropdownItems()}
                </DropdownMenu.Content>
              </DropdownMenu.Root>
              <IconButton
                label={`在 ${workspace.name} 新建任务`}
                className="sidebar-project-action sidebar-project-add"
                onClick={() => newTask(workspace.id)}
              >
                <Plus size={13} />
              </IconButton>
            </div>
          </div>
        </ContextMenu.Trigger>
        <ContextMenu.Content>
          {bulkActions ? (
            <BulkContextItems actions={bulkActions} />
          ) : (
            renderContextItems()
          )}
        </ContextMenu.Content>
      </ContextMenu.Root>

      <Dialog.Root
        open={dialog === "edit"}
        onOpenChange={(open) => {
          if (!open && !busy) setDialog(null);
        }}
      >
        <Dialog.Content className="workspace-dialog">
          <Dialog.Title>编辑项目</Dialog.Title>
          <Dialog.Description>
            修改项目名称与新建会话时的默认 Agent、模型、思考档位、审批策略及
            Worktree 偏好（未指定项自动跟随全局默认）。
          </Dialog.Description>
          <div className="workspace-dialog-path" title={workspace.path}>
            {workspace.sshHostId
              ? `${hostName} · ${workspace.path}`
              : workspace.path}
          </div>
          <form
            className="workspace-edit-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submitEdit();
            }}
          >
            <label
              className="workspace-edit-field"
              htmlFor={`workspace-name-${workspace.id}`}
            >
              <span>项目名称</span>
              <Input
                id={`workspace-name-${workspace.id}`}
                aria-label="项目名称"
                value={name}
                disabled={busy}
                required
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label
              className="workspace-edit-field"
              htmlFor={`workspace-provider-${workspace.id}`}
            >
              <span>默认 Provider</span>
              <select
                id={`workspace-provider-${workspace.id}`}
                aria-label="默认 Provider"
                className="workspace-edit-select"
                value={defaultProvider}
                disabled={busy}
                onChange={(event) => handleProviderChange(event.target.value)}
              >
                <option value="">跟随全局默认</option>
                {eligibleProviders.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.displayName || provider.id}
                  </option>
                ))}
                {!hasSavedProviderOption && (
                  <option value={defaultProvider}>{defaultProvider}</option>
                )}
              </select>
            </label>

            <label
              className="workspace-edit-field"
              htmlFor={`workspace-model-${workspace.id}`}
            >
              <span>默认模型</span>
              <select
                id={`workspace-model-${workspace.id}`}
                aria-label="默认模型"
                className="workspace-edit-select"
                value={effectiveProviderId ? defaultModel : ""}
                disabled={busy || !effectiveProviderId}
                onChange={(event) => handleModelChange(event.target.value)}
              >
                <option value="">跟随全局/Agent 默认</option>
                {models.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.displayName}
                  </option>
                ))}
                {effectiveProviderId && !hasSavedModelOption && (
                  <option value={defaultModel}>
                    {defaultModel}（当前不可用）
                  </option>
                )}
              </select>
              {!effectiveProviderId && (
                <span className="workspace-edit-hint">
                  选择具体默认 Agent（或在全局通用设置中指定默认
                  Agent）后可配置项目默认模型。
                </span>
              )}
            </label>

            <label
              className="workspace-edit-field"
              htmlFor={`workspace-effort-${workspace.id}`}
            >
              <span>默认思考档位</span>
              <select
                id={`workspace-effort-${workspace.id}`}
                aria-label="默认思考档位"
                className="workspace-edit-select"
                value={effectiveEffortValue}
                disabled={busy || effortDisabled}
                onChange={(event) =>
                  setDefaultEffort(event.target.value as Effort | "")
                }
              >
                <option value="">跟随全局/模型默认</option>
                {availableEfforts.map((effort) => (
                  <option key={effort} value={effort}>
                    {effortLabels[effort]}
                  </option>
                ))}
              </select>
              {effortDisabled && (
                <span className="workspace-edit-hint">
                  当前所选模型不支持调节思考档位。
                </span>
              )}
            </label>

            <label
              className="workspace-edit-field"
              htmlFor={`workspace-approval-${workspace.id}`}
            >
              <span>默认审批策略</span>
              <select
                id={`workspace-approval-${workspace.id}`}
                aria-label="默认审批策略"
                className="workspace-edit-select"
                value={defaultApprovalPolicy}
                disabled={busy}
                onChange={(event) =>
                  setDefaultApprovalPolicy(
                    event.target.value as ApprovalPolicy | "",
                  )
                }
              >
                <option value="">跟随全局默认</option>
                {workspaceApprovalOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            {workspace.isGit && (
              <label
                className="workspace-edit-field"
                htmlFor={`workspace-worktree-${workspace.id}`}
              >
                <span>默认使用独立 Worktree</span>
                <select
                  id={`workspace-worktree-${workspace.id}`}
                  aria-label="默认使用独立 Worktree"
                  className="workspace-edit-select"
                  value={defaultUseWorktree}
                  disabled={busy}
                  onChange={(event) =>
                    setDefaultUseWorktree(
                      event.target.value as "" | "true" | "false",
                    )
                  }
                >
                  <option value="">跟随全局默认</option>
                  <option value="true">默认开启</option>
                  <option value="false">默认关闭</option>
                </select>
              </label>
            )}
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <Button disabled={busy}>取消</Button>
              </Dialog.Close>
              <Button
                type="submit"
                variant="primary"
                disabled={busy || !name.trim()}
              >
                保存
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Root>

      <Dialog.Root
        open={dialog === "remove"}
        onOpenChange={(open) => {
          if (!open && !busy) setDialog(null);
        }}
      >
        <Dialog.Content className="workspace-dialog">
          <Dialog.Title>移除项目</Dialog.Title>
          <Dialog.Description>
            确定移除“{workspace.name}
            ”？仅从 Braid
            侧栏移除项目记录，不会删除硬盘上的代码文件；该项目下若仍有运行中任务请先停止。
          </Dialog.Description>
          {activeTaskCount > 0 && (
            <p className="workspace-remove-warning" role="alert">
              当前有 {activeTaskCount}{" "}
              个运行中任务，继续移除将终止并清理这些任务记录。
            </p>
          )}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submitRemove();
            }}
          >
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <Button disabled={busy}>取消</Button>
              </Dialog.Close>
              <Button type="submit" variant="danger" disabled={busy}>
                移除项目
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}
