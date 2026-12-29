import type {
  ProviderInfo,
  SkinIconSlot,
  Task,
  TaskCliResumeInfo,
} from "@braid/protocol-ts";
import {
  Archive,
  ArchiveRestore,
  Copy,
  Ellipsis,
  ExternalLink,
  Hash,
  Pencil,
  Pin,
  PinOff,
  SquareTerminal,
  Terminal,
  Trash2,
  Triangle,
  Workflow,
  X,
} from "lucide-react";
import { type MouseEvent, useLayoutEffect, useRef, useState } from "react";
import { openInEditor, reportError } from "../../app/actions";
import {
  Button,
  ContextMenu,
  Dialog,
  DropdownMenu,
  IconButton,
  Input,
  ProviderDot,
  taskStatusLabels,
} from "../../components/ui";
import { t, useT } from "../../i18n";
import { useCompareStore } from "../../stores/compare";
import { useProvidersStore } from "../../stores/providers";
import { useSkinsStore } from "../../stores/skins";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkflowsStore } from "../../stores/workflows";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { SkinIcon } from "../skins/SkinIcon";
import {
  continueInBuiltinTerminal,
  continueInExternalTerminal,
  copyCliResumeCommand,
  copyProviderSessionId,
  fetchCliResumeInfo,
  getCliResumeMenuState,
} from "../terminal/cli-resume";
import { type BulkMenuAction, hasSelectionModifier } from "./multi-select";
import "../../app/app-shell-polish.css";

export function BulkContextItems({
  actions,
}: {
  actions: readonly BulkMenuAction[];
}) {
  return actions.map(({ label, run, danger, disabled }) => (
    <ContextMenu.Item
      key={label}
      data-danger={danger}
      disabled={disabled}
      onSelect={run}
    >
      {label}
    </ContextMenu.Item>
  ));
}

function activeStatusIndicator(task: Task): {
  kind: "running" | "starting" | "awaitingApproval" | "unread" | "failed";
  label: string;
} | null {
  if (task.status === "running") {
    return { kind: "running", label: taskStatusLabels.running };
  }
  if (task.status === "starting") {
    return { kind: "starting", label: taskStatusLabels.starting };
  }
  if (task.status === "awaitingApproval") {
    return {
      kind: "awaitingApproval",
      label: taskStatusLabels.awaitingApproval,
    };
  }
  if (task.status === "failed") {
    return { kind: "failed", label: taskStatusLabels.failed };
  }
  if (task.status === "idle" && task.unread) {
    return { kind: "unread", label: t("status.task.unread") };
  }
  return null;
}

function formatShortAgentName(
  providerId: string,
  providers: readonly ProviderInfo[],
  preferredLabel?: string,
): { shortLabel: string; fullLabel: string } {
  const matched = providers.find((item) => item.id === providerId);
  const fullLabel =
    preferredLabel?.trim() || matched?.displayName || providerId;
  const baseId = providerId.startsWith("ssh:")
    ? (providerId.split(":").at(-1) ?? providerId)
    : providerId;
  // `acp:<slug>` custom agents reuse first-party short names when the slug matches.
  const agentId = baseId.startsWith("acp:") ? baseId.slice(4) : baseId;
  switch (agentId) {
    case "agy":
      return { shortLabel: "agy", fullLabel };
    case "codex":
      return { shortLabel: "Codex", fullLabel };
    case "claude":
      return { shortLabel: "Claude", fullLabel };
    case "opencode":
      return { shortLabel: "OpenCode", fullLabel };
    case "pi":
      return { shortLabel: "Pi", fullLabel };
    case "kimi":
      return { shortLabel: "Kimi", fullLabel };
    case "minimax":
      return { shortLabel: "MiniMax", fullLabel };
    case "mock":
      return { shortLabel: "Mock", fullLabel };
    default: {
      const compact = fullLabel.split(/\s+/)[0] || baseId;
      return {
        shortLabel: compact.length > 10 ? `${compact.slice(0, 9)}…` : compact,
        fullLabel,
      };
    }
  }
}

/** Minimal single-line sidebar row with subtle active status dot, agent badge, and hover/context menu. */
export function TaskRow({
  task,
  selected,
  indented = false,
  onSelect,
  bulkActions,
}: {
  task: Task;
  selected: boolean;
  indented?: boolean;
  onSelect: (event: MouseEvent<HTMLButtonElement>) => void;
  bulkActions?: readonly BulkMenuAction[];
  now?: number;
}) {
  const tr = useT();
  const [dialog, setDialog] = useState<"rename" | "delete" | null>(null);
  const [title, setTitle] = useState(task.title);
  const [busy, setBusy] = useState(false);
  const [inlineTitle, setInlineTitle] = useState<string | null>(null);
  const [resumeEntry, setResumeEntry] = useState<{
    key: string;
    info: TaskCliResumeInfo;
  } | null>(null);
  const inlineInput = useRef<HTMLInputElement>(null);
  const editingInline = useRef(false);
  const resumeRequestId = useRef(0);
  const update = useTasksStore((state) => state.update);
  const remove = useTasksStore((state) => state.remove);
  const providers = useProvidersStore((state) => state.providers);
  const workspace = useWorkspacesStore((state) =>
    state.workspaces.find((item) => item.id === task.workspaceId),
  );
  const compareEntryLabel = useCompareStore((state) => {
    for (const comparison of state.comparisons) {
      const entry = comparison.entries.find((item) => item.taskId === task.id);
      if (entry) return entry.label;
    }
    return undefined;
  });
  const isCompareTask = compareEntryLabel !== undefined;
  const agentBadge = {
    ...formatShortAgentName(task.provider, providers, compareEntryLabel),
    isCompare: isCompareTask,
  };
  const rowTooltip = !task.title.includes(agentBadge.shortLabel)
    ? tr("sidebar.task.compareAgentTitle", {
        title: task.title,
        agent: agentBadge.fullLabel,
      })
    : task.title;
  const isScratch = isScratchWorkspace(task.workspaceId);
  const indicator = activeStatusIndicator(task);
  const isEditingInline = inlineTitle !== null;
  const resumeKey = `${task.id}|${task.provider}|${task.providerSessionId ?? ""}|${task.archived}`;
  const resumeInfo = resumeEntry?.key === resumeKey ? resumeEntry.info : null;

  const loadResumeInfo = () => {
    const reqId = ++resumeRequestId.current;
    const key = resumeKey;
    void fetchCliResumeInfo(task.id).then((info) => {
      if (resumeRequestId.current === reqId && info) {
        setResumeEntry({ key, info });
      }
    });
  };

  useLayoutEffect(() => {
    if (isEditingInline) {
      inlineInput.current?.focus();
      inlineInput.current?.select();
    }
  }, [isEditingInline]);

  function finishInline(save: boolean, value: string) {
    if (!editingInline.current) return;
    editingInline.current = false;
    setInlineTitle(null);
    const next = value.trim();
    if (save && next && next !== task.title) {
      void update(task.id, { title: next }).catch(reportError);
    }
  }

  const pinLabel = task.pinned ? tr("common.unpin") : tr("common.pin");
  const archiveLabel = task.archived
    ? tr("common.unarchive")
    : tr("common.archive");
  const PinIcon = task.pinned ? PinOff : Pin;
  const ArchiveIcon = task.archived ? ArchiveRestore : Archive;
  const togglePin = () => {
    void update(task.id, { pinned: !task.pinned }).catch(reportError);
  };
  const toggleArchive = () => {
    void update(task.id, { archived: !task.archived }).catch(reportError);
  };
  const cliMenu = getCliResumeMenuState(task, workspace, resumeInfo);
  const canPromoteToWorkflow =
    !task.archived &&
    (task.status === "idle" || task.status === "disconnected");
  const promoteToWorkflow = () => {
    useWorkflowsStore.getState().setPendingSourceTaskId(task.id);
    useUiStore.getState().openWorkflows(null);
  };
  const primaryActions = [
    {
      label: tr("common.rename"),
      icon: Pencil,
      run: () => {
        setTitle(task.title);
        setDialog("rename");
      },
    },
    { label: pinLabel, icon: PinIcon, run: togglePin },
    { label: archiveLabel, icon: ArchiveIcon, run: toggleArchive },
    ...(!isScratch
      ? [
          {
            label: tr("common.openInEditor"),
            icon: ExternalLink,
            run: () => {
              void openInEditor(task).catch(reportError);
            },
          },
        ]
      : []),
  ];
  const cliActions = [
    {
      label: tr("cliResume.openInBuiltinTerminal"),
      icon: SquareTerminal,
      disabled: !cliMenu.canBuiltinTerminal,
      run: () => {
        void continueInBuiltinTerminal(task);
      },
    },
    {
      label: tr("cliResume.openInExternalTerminal"),
      icon: Terminal,
      disabled: !cliMenu.canExternalTerminal,
      run: () => {
        void continueInExternalTerminal(task, workspace, resumeInfo);
      },
    },
    {
      label: tr("cliResume.copyCommand"),
      icon: Copy,
      disabled: !cliMenu.canCopyCommand,
      run: () => {
        void copyCliResumeCommand(task);
      },
    },
    {
      label: tr("cliResume.copySessionId"),
      icon: Hash,
      disabled: !cliMenu.canCopySessionId,
      run: () => {
        void copyProviderSessionId(task, resumeInfo);
      },
    },
  ];
  const deleteAction = {
    label: tr("common.delete"),
    icon: Trash2,
    run: () => setDialog("delete"),
    danger: true,
  };

  async function submit() {
    if (busy) return;
    setBusy(true);
    try {
      if (dialog === "rename" && title.trim())
        await update(task.id, { title: title.trim() });
      if (dialog === "delete") await remove(task.id);
      setDialog(null);
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  const indicatorSlot: SkinIconSlot | undefined =
    indicator?.kind === "running"
      ? "statusRunning"
      : indicator?.kind === "starting"
        ? "statusStarting"
        : indicator?.kind === "awaitingApproval"
          ? "statusApproval"
          : indicator?.kind === "failed"
            ? "statusFailed"
            : indicator?.kind === "unread"
              ? "statusUnread"
              : undefined;
  const customIndicatorAsset = useSkinsStore((state) =>
    indicatorSlot ? state.iconAssets[indicatorSlot] : undefined,
  );
  const showCustomIndicator = Boolean(indicatorSlot && customIndicatorAsset);

  return (
    <>
      <ContextMenu.Root
        onOpenChange={(open) => {
          if (open && !bulkActions) loadResumeInfo();
        }}
      >
        <ContextMenu.Trigger asChild>
          <div
            className="task-row"
            data-status={task.status}
            data-selected={selected}
            data-bulk-selected={Boolean(bulkActions) || undefined}
            data-indented={indented || undefined}
            data-archived={task.archived}
            data-task-id={task.id}
          >
            {inlineTitle !== null ? (
              <input
                ref={inlineInput}
                className="task-row-title-input"
                aria-label={tr("sidebar.task.titleAria")}
                value={inlineTitle}
                onChange={(event) => setInlineTitle(event.currentTarget.value)}
                onBlur={(event) =>
                  finishInline(true, event.currentTarget.value)
                }
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Enter" || event.key === "Escape") {
                    event.preventDefault();
                    finishInline(
                      event.key === "Enter",
                      event.currentTarget.value,
                    );
                  }
                }}
              />
            ) : (
              <button
                type="button"
                className="task-row-select"
                aria-current={selected || undefined}
                aria-pressed={bulkActions ? true : undefined}
                aria-label={task.title}
                title={rowTooltip}
                onClick={onSelect}
                onDoubleClick={(event) => {
                  if (bulkActions || hasSelectionModifier(event)) return;
                  editingInline.current = true;
                  setInlineTitle(task.title);
                }}
              >
                {indicator && (
                  <span
                    className="task-row-status-dot"
                    data-kind={indicator.kind}
                    data-custom-icon={showCustomIndicator ? "true" : undefined}
                    data-running-custom={
                      indicator.kind === "running" && showCustomIndicator
                        ? "true"
                        : undefined
                    }
                    role="img"
                    aria-label={indicator.label}
                  >
                    {showCustomIndicator && indicatorSlot ? (
                      <SkinIcon slot={indicatorSlot} size={13} />
                    ) : indicator.kind === "awaitingApproval" ? (
                      <Triangle
                        size={9}
                        fill="currentColor"
                        aria-hidden="true"
                      />
                    ) : indicator.kind === "failed" ? (
                      <X size={10} strokeWidth={2.5} aria-hidden="true" />
                    ) : (
                      <span aria-hidden="true" />
                    )}
                  </span>
                )}
                <span className="task-row-title">{task.title}</span>
                <span
                  className="task-row-agent"
                  data-compare={agentBadge.isCompare || undefined}
                  data-provider={task.provider}
                  title={agentBadge.fullLabel}
                >
                  <ProviderDot provider={task.provider} />
                  <span className="task-row-agent-label">
                    {agentBadge.shortLabel}
                  </span>
                </span>
              </button>
            )}
            <div className="task-row-actions">
              <DropdownMenu.Root
                modal={false}
                onOpenChange={(open) => {
                  if (open) loadResumeInfo();
                }}
              >
                <DropdownMenu.Trigger asChild>
                  <IconButton label={tr("sidebar.task.moreActions")}>
                    <Ellipsis size={15} aria-hidden="true" />
                  </IconButton>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="end">
                  {primaryActions.map(({ label, icon: Icon, run }) => (
                    <DropdownMenu.Item
                      key={label}
                      className="ui-menu-item"
                      onSelect={run}
                    >
                      <Icon size={14} aria-hidden="true" />
                      {label}
                    </DropdownMenu.Item>
                  ))}
                  <DropdownMenu.Item
                    className="ui-menu-item"
                    disabled={!canPromoteToWorkflow}
                    onSelect={promoteToWorkflow}
                  >
                    <Workflow size={14} aria-hidden="true" />
                    {tr("workflows.promote.menuItem")}
                  </DropdownMenu.Item>
                  <DropdownMenu.Separator className="ui-menu-separator" />
                  <DropdownMenu.Label className="ui-menu-label">
                    {tr("cliResume.menuSection")}
                  </DropdownMenu.Label>
                  {cliActions.map(({ label, icon: Icon, run, disabled }) => (
                    <DropdownMenu.Item
                      key={label}
                      className="ui-menu-item"
                      disabled={disabled}
                      onSelect={run}
                    >
                      <Icon size={14} aria-hidden="true" />
                      {label}
                    </DropdownMenu.Item>
                  ))}
                  <DropdownMenu.Separator className="ui-menu-separator" />
                  <DropdownMenu.Item
                    className="ui-menu-item"
                    data-danger={deleteAction.danger}
                    onSelect={deleteAction.run}
                  >
                    <deleteAction.icon size={14} aria-hidden="true" />
                    {deleteAction.label}
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Root>
            </div>
          </div>
        </ContextMenu.Trigger>
        <ContextMenu.Content>
          {bulkActions ? (
            <BulkContextItems actions={bulkActions} />
          ) : (
            <>
              {primaryActions.map(({ label, icon: Icon, run }) => (
                <ContextMenu.Item
                  key={label}
                  className="ui-menu-item"
                  onSelect={run}
                >
                  <Icon size={14} aria-hidden="true" />
                  {label}
                </ContextMenu.Item>
              ))}
              <ContextMenu.Item
                className="ui-menu-item"
                disabled={!canPromoteToWorkflow}
                onSelect={promoteToWorkflow}
              >
                <Workflow size={14} aria-hidden="true" />
                {tr("workflows.promote.menuItem")}
              </ContextMenu.Item>
              <ContextMenu.Separator className="ui-menu-separator" />
              <ContextMenu.Label className="ui-menu-label">
                {tr("cliResume.menuSection")}
              </ContextMenu.Label>
              {cliActions.map(({ label, icon: Icon, run, disabled }) => (
                <ContextMenu.Item
                  key={label}
                  className="ui-menu-item"
                  disabled={disabled}
                  onSelect={run}
                >
                  <Icon size={14} aria-hidden="true" />
                  {label}
                </ContextMenu.Item>
              ))}
              <ContextMenu.Separator className="ui-menu-separator" />
              <ContextMenu.Item
                className="ui-menu-item"
                data-danger={deleteAction.danger}
                onSelect={deleteAction.run}
              >
                <deleteAction.icon size={14} aria-hidden="true" />
                {deleteAction.label}
              </ContextMenu.Item>
            </>
          )}
        </ContextMenu.Content>
      </ContextMenu.Root>
      <Dialog.Root
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setDialog(null);
        }}
      >
        <Dialog.Content>
          <Dialog.Title>
            {dialog === "rename"
              ? tr("sidebar.task.renameTitle")
              : tr("sidebar.task.deleteTitle")}
          </Dialog.Title>
          <Dialog.Description>
            {dialog === "rename"
              ? tr("sidebar.task.renameDesc")
              : tr("sidebar.task.deleteDesc", { title: task.title })}
          </Dialog.Description>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {dialog === "rename" && (
              <Input
                aria-label={tr("sidebar.task.inputAria")}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                required
              />
            )}
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <Button disabled={busy}>{tr("common.cancel")}</Button>
              </Dialog.Close>
              <Button
                type="submit"
                variant={dialog === "delete" ? "danger" : "primary"}
                disabled={busy || (dialog === "rename" && !title.trim())}
              >
                {dialog === "rename" ? tr("common.save") : tr("common.delete")}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}
