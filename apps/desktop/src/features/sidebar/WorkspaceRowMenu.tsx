import type {
  ApprovalPolicy,
  Effort,
  Workspace,
  WorkspacePatch,
} from "@braid/protocol-ts";
import { invoke } from "@tauri-apps/api/core";
import {
  Archive,
  ArchiveRestore,
  Copy,
  Ellipsis,
  ExternalLink,
  FolderOpen,
  FolderPlus,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Server,
  Terminal,
  Trash2,
  X,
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
  StatusIcon,
  toast,
} from "../../components/ui";
import { type MessageKey, useT } from "../../i18n";
import { api, isMockApi } from "../../lib/ipc";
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
import { ProjectFolderIcon } from "./FolderIcons";
import type { BulkMenuAction } from "./multi-select";
import { RemoteDirPickerDialog } from "./RemoteDirPickerDialog";
import { BulkContextItems } from "./TaskRow";

const allEfforts = Object.keys(effortLabels) as Effort[];

function normalizeDirComparable(raw: string, remote: boolean): string {
  const replaced = raw.trim().replace(/\\/g, "/");
  const stripped =
    replaced.length > 1 ? replaced.replace(/\/+$/, "") : replaced;
  if (!remote && /^[A-Za-z]:\//.test(stripped)) {
    return stripped.toLowerCase();
  }
  return stripped;
}

function isNestedDirPair(a: string, b: string, remote: boolean): boolean {
  const ka = normalizeDirComparable(a, remote);
  const kb = normalizeDirComparable(b, remote);
  if (!ka || !kb || ka === kb) return false;
  const pa = ka === "/" ? "/" : `${ka}/`;
  const pb = kb === "/" ? "/" : `${kb}/`;
  return kb.startsWith(pa) || ka.startsWith(pb);
}

const workspaceApprovalOptions: readonly {
  value: ApprovalPolicy;
  labelKey: MessageKey;
}[] = [
  { value: "ask", labelKey: "approval.policy.ask" },
  { value: "autoEdit", labelKey: "approval.policy.autoEdit" },
  { value: "fullAuto", labelKey: "approval.policy.fullAuto" },
];

interface WorkspaceRowMenuProps {
  workspace: Workspace;
  expanded: boolean;
  hostName?: string;
  activeScheduleCount?: number;
  runningTaskCount?: number;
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
  activeScheduleCount = 0,
  runningTaskCount = 0,
  onToggle,
  bulkActions,
}: WorkspaceRowMenuProps) {
  const t = useT();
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
  const [additionalPaths, setAdditionalPaths] = useState<string[]>(
    workspace.additionalPaths ?? [],
  );
  const [remotePickerOpen, setRemotePickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const updateWorkspace = useWorkspacesStore((state) => state.update);
  const removeWorkspace = useWorkspacesStore((state) => state.remove);
  const providers = useProvidersStore((state) => state.providers);
  const providerConfigs = useProviderConfigsStore((state) => state.configs);
  const settings = useSettingsStore((state) => state.settings);
  const tasks = useTasksStore((state) => state.tasks);

  const isRemote = Boolean(workspace.sshHostId);
  const savedAdditionalPaths = workspace.additionalPaths ?? [];
  const additionalPathsChanged =
    additionalPaths.length !== savedAdditionalPaths.length ||
    additionalPaths.some((dir, index) => dir !== savedAdditionalPaths[index]);
  const hasActiveSchedules = activeScheduleCount > 0;
  const hasRunningTasks = runningTaskCount > 0;
  const baseTitle = workspace.sshHostId
    ? `${hostName} · ${workspace.path}`
    : workspace.path;
  const titleParts = [baseTitle];
  if (savedAdditionalPaths.length > 0) {
    titleParts.push(
      t("sidebar.workspace.additionalDirsTooltip", {
        count: savedAdditionalPaths.length,
      }),
    );
  }
  if (hasRunningTasks) {
    titleParts.push(
      t("sidebar.workspace.runningTasksHint", { count: runningTaskCount }),
    );
  }
  if (hasActiveSchedules) {
    titleParts.push(
      t("sidebar.workspace.activeSchedulesHint", {
        count: activeScheduleCount,
      }),
    );
  }
  const projectTitle = titleParts.join(" · ");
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
    setAdditionalPaths([...(workspace.additionalPaths ?? [])]);
    setRemotePickerOpen(false);
    setDialog("edit");
  }

  function appendAdditionalDirs(rawPaths: readonly string[]) {
    const primaryKey = normalizeDirComparable(workspace.path, isRemote);
    const existingKeys = new Set(
      additionalPaths.map((dir) => normalizeDirComparable(dir, isRemote)),
    );
    const accepted: string[] = [];
    let skippedPrimary = false;
    let skippedDuplicate = false;
    let hasNested = false;

    for (const raw of rawPaths) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const key = normalizeDirComparable(trimmed, isRemote);
      if (key === primaryKey) {
        skippedPrimary = true;
        continue;
      }
      if (existingKeys.has(key)) {
        skippedDuplicate = true;
        continue;
      }
      if (
        [workspace.path, ...additionalPaths, ...accepted].some((existing) =>
          isNestedDirPair(existing, trimmed, isRemote),
        )
      ) {
        hasNested = true;
      }
      existingKeys.add(key);
      accepted.push(trimmed);
    }

    if (accepted.length > 0) {
      setAdditionalPaths((prev) => [...prev, ...accepted]);
    }
    if (skippedPrimary) {
      toast(t("sidebar.workspace.additionalDirIsPrimary"), "info");
    } else if (skippedDuplicate && accepted.length === 0) {
      toast(t("sidebar.workspace.additionalDirDuplicate"), "info");
    } else if (hasNested) {
      toast(t("sidebar.workspace.additionalDirNestedHint"), "info");
    }
  }

  async function handleAddAdditionalDirs() {
    if (busy) return;
    if (isRemote) {
      setRemotePickerOpen(true);
      return;
    }
    try {
      const picked = isMockApi
        ? window.prompt(t("sidebar.workspace.promptAdditionalDir"))
        : await invoke<string | string[] | null>("plugin:dialog|open", {
            options: {
              directory: true,
              multiple: true,
              title: t("sidebar.workspace.addAdditionalDirTitle"),
            },
          });
      const rawPaths = Array.isArray(picked)
        ? picked
        : typeof picked === "string"
          ? isMockApi
            ? picked.split(/[\r\n,，]+/)
            : [picked]
          : [];
      if (rawPaths.length > 0) {
        appendAdditionalDirs(rawPaths);
      }
    } catch (error) {
      reportError(error);
    }
  }

  function removeAdditionalDir(target: string) {
    if (busy) return;
    setAdditionalPaths((prev) => prev.filter((item) => item !== target));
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
      toast(t("sidebar.workspace.copiedRemotePath"));
    } catch (error) {
      reportError(error);
    }
  }

  const menuActions: MenuAction[] = [
    {
      kind: "item",
      label: t("titlebar.file.newChat"),
      icon: Plus,
      run: () => newTask(workspace.id),
    },
    {
      kind: "item",
      label: workspace.pinned ? t("common.unpin") : t("sidebar.workspace.pin"),
      icon: workspace.pinned ? PinOff : Pin,
      run: () => {
        void updateWorkspace(workspace.id, { pinned: !workspace.pinned }).catch(
          reportError,
        );
      },
    },
    {
      kind: "item",
      label: t("sidebar.workspace.editMenu"),
      icon: Pencil,
      run: openEditDialog,
    },
    { kind: "separator", key: "sep-open" },
    ...(isRemote
      ? [
          {
            kind: "item" as const,
            label: t("sidebar.workspace.copyRemotePath"),
            icon: Copy,
            run: () => {
              void copyRemotePath();
            },
          },
        ]
      : [
          {
            kind: "item" as const,
            label: t("sidebar.workspace.openExplorer"),
            icon: FolderOpen,
            run: () => {
              void api
                .workspaceOpenExternal(workspace.id, "explorer")
                .catch(reportError);
            },
          },
          {
            kind: "item" as const,
            label: t("sidebar.workspace.openEditor"),
            icon: ExternalLink,
            run: () => {
              void api
                .workspaceOpenExternal(workspace.id, "editor")
                .catch(reportError);
            },
          },
          {
            kind: "item" as const,
            label: t("sidebar.workspace.openTerminal"),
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
      label: workspace.archived
        ? t("common.unarchive")
        : t("sidebar.workspace.archive"),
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
      label: t("sidebar.workspace.remove"),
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
        ...(additionalPathsChanged ? { additionalPaths } : {}),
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
            data-scheduled={hasActiveSchedules || undefined}
            data-running={hasRunningTasks || undefined}
            data-running-count={hasRunningTasks ? runningTaskCount : undefined}
            data-bulk-selected={Boolean(bulkActions) || undefined}
            data-workspace-id={workspace.id}
          >
            <button
              type="button"
              className="sidebar-project-toggle"
              aria-expanded={expanded}
              aria-pressed={bulkActions ? true : undefined}
              title={projectTitle}
              onClick={onToggle}
            >
              <ProjectFolderIcon
                expanded={expanded}
                scheduled={hasActiveSchedules}
                running={hasRunningTasks}
                size={14}
              />
              <span className="sidebar-project-name">{workspace.name}</span>
              {workspace.pinned && (
                <Pin
                  size={11}
                  className="sidebar-pin-icon"
                  role="img"
                  aria-label={t("common.pinned")}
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
                <span className="sidebar-archived-tag">
                  {t("common.archived")}
                </span>
              )}
              {hasRunningTasks && (
                <span
                  className="sidebar-project-running"
                  data-testid={`project-running-${workspace.id}`}
                  title={t("sidebar.workspace.runningTasksHint", {
                    count: runningTaskCount,
                  })}
                >
                  <StatusIcon status="running" />
                  {runningTaskCount > 1 && (
                    <span className="sidebar-project-running-count">
                      {runningTaskCount}
                    </span>
                  )}
                </span>
              )}
            </button>
            <div className="sidebar-project-actions">
              <DropdownMenu.Root modal={false}>
                <DropdownMenu.Trigger asChild>
                  <IconButton
                    label={t("sidebar.workspace.moreActions", {
                      name: workspace.name,
                    })}
                    className="sidebar-project-action"
                  >
                    <Ellipsis size={14} aria-hidden="true" />
                  </IconButton>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="end">
                  {renderDropdownItems()}
                </DropdownMenu.Content>
              </DropdownMenu.Root>
              <IconButton
                label={t("sidebar.workspace.newTaskIn", {
                  name: workspace.name,
                })}
                className="sidebar-project-action sidebar-project-add"
                onClick={() => newTask(workspace.id)}
              >
                <Plus size={13} aria-hidden="true" />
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
          <Dialog.Title>{t("sidebar.workspace.editTitle")}</Dialog.Title>
          <Dialog.Description>
            {t("sidebar.workspace.editDesc")}
          </Dialog.Description>
          <section
            className="workspace-dirs-section"
            aria-label={t("sidebar.workspace.directories")}
          >
            <div className="workspace-dirs-header">
              <span>{t("sidebar.workspace.directories")}</span>
              <Button
                type="button"
                className="workspace-dirs-add-btn"
                disabled={busy}
                onClick={() => void handleAddAdditionalDirs()}
              >
                <FolderPlus size={13} aria-hidden="true" />
                <span>{t("sidebar.workspace.addAdditionalDir")}</span>
              </Button>
            </div>
            <div className="workspace-dir-list">
              <div className="workspace-dir-row" data-primary="true">
                <span className="workspace-dir-badge">
                  {t("sidebar.workspace.primaryDirBadge")}
                </span>
                <span className="workspace-dir-path" title={workspace.path}>
                  {workspace.sshHostId
                    ? `${hostName} · ${workspace.path}`
                    : workspace.path}
                </span>
              </div>
              {additionalPaths.map((dirPath) => (
                <div key={dirPath} className="workspace-dir-row">
                  <span className="workspace-dir-badge" data-secondary="true">
                    {t("sidebar.workspace.additionalDirBadge")}
                  </span>
                  <span className="workspace-dir-path" title={dirPath}>
                    {dirPath}
                  </span>
                  <IconButton
                    label={t("sidebar.workspace.removeAdditionalDirAria", {
                      path: dirPath,
                    })}
                    className="workspace-dir-remove"
                    disabled={busy}
                    onClick={() => removeAdditionalDir(dirPath)}
                  >
                    <X size={13} aria-hidden="true" />
                  </IconButton>
                </div>
              ))}
            </div>
            <p className="workspace-edit-hint">
              {t("sidebar.workspace.directoriesHint")}
            </p>
            {activeTaskCount > 0 && additionalPathsChanged && (
              <p className="workspace-dirs-running-note" role="status">
                {t("sidebar.workspace.additionalDirsRunningHint", {
                  count: activeTaskCount,
                })}
              </p>
            )}
          </section>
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
              <span>{t("sidebar.workspace.name")}</span>
              <Input
                id={`workspace-name-${workspace.id}`}
                aria-label={t("sidebar.workspace.name")}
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
              <span>{t("sidebar.workspace.defaultProvider")}</span>
              <select
                id={`workspace-provider-${workspace.id}`}
                aria-label={t("sidebar.workspace.defaultProvider")}
                className="workspace-edit-select"
                value={defaultProvider}
                disabled={busy}
                onChange={(event) => handleProviderChange(event.target.value)}
              >
                <option value="">{t("sidebar.workspace.followGlobal")}</option>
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
              <span>{t("settings.general.defaultModel")}</span>
              <select
                id={`workspace-model-${workspace.id}`}
                aria-label={t("settings.general.defaultModel")}
                className="workspace-edit-select"
                value={effectiveProviderId ? defaultModel : ""}
                disabled={busy || !effectiveProviderId}
                onChange={(event) => handleModelChange(event.target.value)}
              >
                <option value="">
                  {t("sidebar.workspace.followGlobalAgent")}
                </option>
                {models.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.displayName}
                  </option>
                ))}
                {effectiveProviderId && !hasSavedModelOption && (
                  <option value={defaultModel}>
                    {t("settings.general.modelUnavailable", {
                      id: defaultModel,
                    })}
                  </option>
                )}
              </select>
              {!effectiveProviderId && (
                <span className="workspace-edit-hint">
                  {t("sidebar.workspace.defaultModelHint")}
                </span>
              )}
            </label>

            <label
              className="workspace-edit-field"
              htmlFor={`workspace-effort-${workspace.id}`}
            >
              <span>{t("settings.general.defaultEffort")}</span>
              <select
                id={`workspace-effort-${workspace.id}`}
                aria-label={t("settings.general.defaultEffort")}
                className="workspace-edit-select"
                value={effectiveEffortValue}
                disabled={busy || effortDisabled}
                onChange={(event) =>
                  setDefaultEffort(event.target.value as Effort | "")
                }
              >
                <option value="">
                  {t("sidebar.workspace.followGlobalModel")}
                </option>
                {availableEfforts.map((effort) => (
                  <option key={effort} value={effort}>
                    {effortLabels[effort]}
                  </option>
                ))}
              </select>
              {effortDisabled && (
                <span className="workspace-edit-hint">
                  {t("sidebar.workspace.defaultEffortHint")}
                </span>
              )}
            </label>

            <label
              className="workspace-edit-field"
              htmlFor={`workspace-approval-${workspace.id}`}
            >
              <span>{t("settings.general.defaultApproval")}</span>
              <select
                id={`workspace-approval-${workspace.id}`}
                aria-label={t("settings.general.defaultApproval")}
                className="workspace-edit-select"
                value={defaultApprovalPolicy}
                disabled={busy}
                onChange={(event) =>
                  setDefaultApprovalPolicy(
                    event.target.value as ApprovalPolicy | "",
                  )
                }
              >
                <option value="">{t("sidebar.workspace.followGlobal")}</option>
                {workspaceApprovalOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {t(opt.labelKey)}
                  </option>
                ))}
              </select>
            </label>

            {workspace.isGit && (
              <label
                className="workspace-edit-field"
                htmlFor={`workspace-worktree-${workspace.id}`}
              >
                <span>{t("sidebar.workspace.defaultWorktree")}</span>
                <select
                  id={`workspace-worktree-${workspace.id}`}
                  aria-label={t("sidebar.workspace.defaultWorktree")}
                  className="workspace-edit-select"
                  value={defaultUseWorktree}
                  disabled={busy}
                  onChange={(event) =>
                    setDefaultUseWorktree(
                      event.target.value as "" | "true" | "false",
                    )
                  }
                >
                  <option value="">
                    {t("sidebar.workspace.followGlobal")}
                  </option>
                  <option value="true">
                    {t("sidebar.workspace.defaultOn")}
                  </option>
                  <option value="false">
                    {t("sidebar.workspace.defaultOff")}
                  </option>
                </select>
              </label>
            )}
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <Button disabled={busy}>{t("common.cancel")}</Button>
              </Dialog.Close>
              <Button
                type="submit"
                variant="primary"
                disabled={busy || !name.trim()}
              >
                {t("common.save")}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Root>

      {workspace.sshHostId && (
        <RemoteDirPickerDialog
          open={remotePickerOpen}
          onOpenChange={setRemotePickerOpen}
          hostId={workspace.sshHostId}
          hostName={hostName || workspace.sshHostId}
          initialPath={workspace.path}
          existingPaths={[workspace.path, ...additionalPaths]}
          onConfirm={(picked) => appendAdditionalDirs(picked)}
        />
      )}

      <Dialog.Root
        open={dialog === "remove"}
        onOpenChange={(open) => {
          if (!open && !busy) setDialog(null);
        }}
      >
        <Dialog.Content className="workspace-dialog">
          <Dialog.Title>{t("sidebar.workspace.remove")}</Dialog.Title>
          <Dialog.Description>
            {t("sidebar.workspace.removeDesc", { name: workspace.name })}
          </Dialog.Description>
          {activeTaskCount > 0 && (
            <p className="workspace-remove-warning" role="alert">
              {t("sidebar.workspace.removeActiveWarn", {
                count: activeTaskCount,
              })}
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
                <Button disabled={busy}>{t("common.cancel")}</Button>
              </Dialog.Close>
              <Button type="submit" variant="danger" disabled={busy}>
                {t("sidebar.workspace.remove")}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}
