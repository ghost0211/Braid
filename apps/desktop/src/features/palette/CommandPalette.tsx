import { Command } from "cmdk";
import { Folder, Search, Terminal } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { reportError, selectWorkspace } from "../../app/actions";
import {
  getCommands,
  matchPalette,
  parsePaletteQuery,
  type Command as RegisteredCommand,
  subscribeCommands,
} from "../../app/commands";
import { Dialog, Kbd, StatusIcon } from "../../components/ui";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";

function ranked<T>(
  items: readonly T[],
  query: string,
  fields: (item: T) => string[],
) {
  return items
    .map((item) => ({ item, score: matchPalette(query, ...fields(item)) }))
    .filter((result) => result.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((result) => result.item);
}

/** Search recent tasks, registered commands, and workspaces. */
export function CommandPalette() {
  const open = useUiStore((state) => state.paletteOpen);
  const setOpen = useUiStore((state) => state.setPaletteOpen);
  const [input, setInput] = useState("");
  useEffect(() => {
    if (!open) setInput("");
  }, [open]);
  const commands = useSyncExternalStore(subscribeCommands, getCommands);
  const tasks = useTasksStore((state) => state.tasks);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const recent = useUiStore((state) => state.recentTaskIds);
  const { scope, query } = parsePaletteQuery(input);
  const show = (category: typeof scope) =>
    scope === category || scope === "all";
  const recentOrder = new Map(recent.map((id, index) => [id, index]));
  const candidates = tasks
    .filter((task) => query || scope === "task" || !task.archived)
    .sort(
      (a, b) =>
        (recentOrder.get(a.id) ?? Infinity) -
          (recentOrder.get(b.id) ?? Infinity) || b.updatedAt - a.updatedAt,
    );

  function run(action: RegisteredCommand["run"]) {
    setOpen(false);
    setInput("");
    void Promise.resolve().then(action).catch(reportError);
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setInput("");
      }}
    >
      <Dialog.Content
        className="palette-dialog"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          document.getElementById("braid-palette-trigger")?.focus();
        }}
      >
        <Dialog.Title className="sr-only">命令面板</Dialog.Title>
        <Dialog.Description className="sr-only">
          搜索任务、命令或工作区。
        </Dialog.Description>
        <Command shouldFilter={false} label="命令面板">
          <div className="palette-search">
            <Search size={16} aria-hidden="true" />
            <Command.Input
              value={input}
              onValueChange={setInput}
              placeholder="搜索任务或执行命令"
            />
            <Kbd>Esc</Kbd>
          </div>
          <Command.List className="palette-results">
            <Command.Empty>没有匹配的结果</Command.Empty>
            {show("task") && (
              <Command.Group
                heading={query || scope === "task" ? "任务" : "最近任务"}
              >
                {ranked(candidates, query, (task) => [
                  task.title,
                  task.provider,
                ])
                  .slice(0, !input.trim() ? 5 : undefined)
                  .map((task) => (
                    <Command.Item
                      key={task.id}
                      value={`task:${task.id}`}
                      onSelect={() =>
                        run(() => useUiStore.getState().selectTask(task.id))
                      }
                    >
                      <StatusIcon status={task.status} unread={task.unread} />
                      {task.title}
                    </Command.Item>
                  ))}
              </Command.Group>
            )}
            {show("command") && (
              <Command.Group heading="命令">
                {ranked(commands, query, (command) => [
                  command.title,
                  ...(command.keywords ?? []),
                  command.shortcut ?? "",
                ]).map((command) => (
                  <Command.Item
                    key={command.id}
                    value={`command:${command.id}`}
                    onSelect={() => run(command.run)}
                  >
                    <Terminal size={14} />
                    {command.title}
                    {command.shortcut && <Kbd>{command.shortcut}</Kbd>}
                  </Command.Item>
                ))}
              </Command.Group>
            )}
            {show("workspace") && (query || scope === "workspace") && (
              <Command.Group heading="工作区">
                {ranked(workspaces, query, (workspace) => [
                  workspace.name,
                  workspace.path,
                ]).map((workspace) => (
                  <Command.Item
                    key={workspace.id}
                    value={`workspace:${workspace.id}`}
                    onSelect={() => run(() => selectWorkspace(workspace.id))}
                  >
                    <Folder size={14} />
                    {workspace.name}
                    <span className="palette-path">{workspace.path}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}
          </Command.List>
          <div className="palette-hints">
            <span>
              <Kbd>&gt;</Kbd> 命令
            </span>
            <span>
              <Kbd>#</Kbd> 任务
            </span>
            <span>
              <Kbd>@</Kbd> 工作区
            </span>
          </div>
        </Command>
      </Dialog.Content>
    </Dialog.Root>
  );
}
