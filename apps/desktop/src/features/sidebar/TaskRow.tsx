import type { Task } from "@braid/protocol-ts";
import {
  Archive,
  ArchiveRestore,
  Ellipsis,
  ExternalLink,
  Pencil,
  Pin,
  PinOff,
  Trash2,
  Triangle,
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
  taskStatusLabels,
} from "../../components/ui";
import { t, useT } from "../../i18n";
import { useTasksStore } from "../../stores/tasks";
import { isScratchWorkspace } from "../../stores/workspaces";
import { type BulkMenuAction, hasSelectionModifier } from "./multi-select";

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

/** Minimal single-line sidebar row with subtle active status dot and hover/context menu. */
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
  const inlineInput = useRef<HTMLInputElement>(null);
  const editingInline = useRef(false);
  const update = useTasksStore((state) => state.update);
  const remove = useTasksStore((state) => state.remove);
  const isScratch = isScratchWorkspace(task.workspaceId);
  const indicator = activeStatusIndicator(task);
  const isEditingInline = inlineTitle !== null;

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
  const actions = [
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
    {
      label: tr("common.delete"),
      icon: Trash2,
      run: () => setDialog("delete"),
      danger: true,
    },
  ];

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

  return (
    <>
      <ContextMenu.Root>
        <ContextMenu.Trigger asChild>
          <div
            className="task-row"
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
                title={task.title}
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
                    role="img"
                    aria-label={indicator.label}
                  >
                    {indicator.kind === "awaitingApproval" ? (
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
              </button>
            )}
            <div className="task-row-actions">
              <DropdownMenu.Root modal={false}>
                <DropdownMenu.Trigger asChild>
                  <IconButton label={tr("sidebar.task.moreActions")}>
                    <Ellipsis size={15} aria-hidden="true" />
                  </IconButton>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="end">
                  {actions.map(({ label, icon: Icon, run, danger }) => (
                    <DropdownMenu.Item
                      key={label}
                      className="ui-menu-item"
                      data-danger={danger}
                      onSelect={run}
                    >
                      <Icon size={14} aria-hidden="true" />
                      {label}
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Root>
            </div>
          </div>
        </ContextMenu.Trigger>
        <ContextMenu.Content>
          {bulkActions ? (
            <BulkContextItems actions={bulkActions} />
          ) : (
            actions.map(({ label, icon: Icon, run, danger }) => (
              <ContextMenu.Item
                key={label}
                className="ui-menu-item"
                data-danger={danger}
                onSelect={run}
              >
                <Icon size={14} aria-hidden="true" />
                {label}
              </ContextMenu.Item>
            ))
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
