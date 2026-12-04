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
} from "lucide-react";
import { useState } from "react";
import { openInEditor, reportError } from "../../app/actions";
import {
  Button,
  ContextMenu,
  Dialog,
  DropdownMenu,
  IconButton,
  Input,
  ProviderDot,
  StatusIcon,
} from "../../components/ui";
import { useTasksStore } from "../../stores/tasks";

function relativeTime(timestamp: number, now: number) {
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 2880) return "昨天";
  return `${Math.floor(minutes / 1440)} 天`;
}

/** Sidebar row with shared actions in the context and overflow menus. */
export function TaskRow({
  task,
  selected,
  onSelect,
  now = Date.now(),
}: {
  task: Task;
  selected: boolean;
  onSelect: () => void;
  now?: number;
}) {
  const [dialog, setDialog] = useState<"rename" | "delete" | null>(null);
  const [title, setTitle] = useState(task.title);
  const [busy, setBusy] = useState(false);
  const update = useTasksStore((state) => state.update);
  const remove = useTasksStore((state) => state.remove);
  const { additions, deletions } = task.diffStats;
  const pinLabel = task.pinned ? "取消置顶" : "置顶";
  const archiveLabel = task.archived ? "取消归档" : "归档";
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
      label: "重命名",
      icon: Pencil,
      run: () => {
        setTitle(task.title);
        setDialog("rename");
      },
    },
    { label: pinLabel, icon: PinIcon, run: togglePin },
    { label: archiveLabel, icon: ArchiveIcon, run: toggleArchive },
    {
      label: "在编辑器打开",
      icon: ExternalLink,
      run: () => {
        void openInEditor(task).catch(reportError);
      },
    },
    {
      label: "删除",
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
            data-archived={task.archived}
            data-task-id={task.id}
          >
            <button
              type="button"
              className="task-row-select"
              aria-current={selected || undefined}
              aria-label={task.title}
              title={task.title}
              onClick={onSelect}
            >
              <StatusIcon status={task.status} unread={task.unread} />
              <ProviderDot provider={task.provider} label={task.provider} />
              <span className="task-row-title">{task.title}</span>
              <span className="task-row-meta">
                {additions > 0 && (
                  <span className="diff-add">+{additions}</span>
                )}
                {deletions > 0 && (
                  <span className="diff-del">−{deletions}</span>
                )}
                {(additions > 0 || deletions > 0) && " · "}
                <time dateTime={new Date(task.updatedAt).toISOString()}>
                  {relativeTime(task.updatedAt, now)}
                </time>
              </span>
            </button>
            <div className="task-row-actions">
              <IconButton label={pinLabel} onClick={togglePin}>
                <PinIcon size={14} />
              </IconButton>
              <IconButton label={archiveLabel} onClick={toggleArchive}>
                <ArchiveIcon size={14} />
              </IconButton>
              <DropdownMenu.Root modal={false}>
                <DropdownMenu.Trigger asChild>
                  <IconButton label="更多任务操作">
                    <Ellipsis size={15} />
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
                      <Icon size={14} />
                      {label}
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Root>
            </div>
          </div>
        </ContextMenu.Trigger>
        <ContextMenu.Content>
          {actions.map(({ label, icon: Icon, run, danger }) => (
            <ContextMenu.Item
              key={label}
              className="ui-menu-item"
              data-danger={danger}
              onSelect={run}
            >
              <Icon size={14} />
              {label}
            </ContextMenu.Item>
          ))}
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
            {dialog === "rename" ? "重命名任务" : "删除任务"}
          </Dialog.Title>
          <Dialog.Description>
            {dialog === "rename"
              ? "为此任务输入新标题。"
              : `确定删除“${task.title}”？此操作无法撤销。`}
          </Dialog.Description>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {dialog === "rename" && (
              <Input
                aria-label="任务标题"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                required
              />
            )}
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <Button disabled={busy}>取消</Button>
              </Dialog.Close>
              <Button
                type="submit"
                variant={dialog === "delete" ? "danger" : "primary"}
                disabled={busy || (dialog === "rename" && !title.trim())}
              >
                {dialog === "rename" ? "保存" : "删除"}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}
