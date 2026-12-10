import type { SearchHit } from "@braid/protocol-ts";
import { Command } from "cmdk";
import { Folder, MessageSquare, Search, Terminal } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { reportError, selectWorkspace } from "../../app/actions";
import {
  getCommands,
  matchPalette,
  parsePaletteQuery,
  type Command as RegisteredCommand,
  subscribeCommands,
} from "../../app/commands";
import { effectiveShortcut } from "../../app/shortcuts";
import { Dialog, Kbd, StatusIcon } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import "./search.css";

interface ContentSearch {
  query: string;
  hits: SearchHit[];
  failed?: boolean;
}

function useContentSearch(query: string) {
  const [result, setResult] = useState<ContentSearch>();
  useEffect(() => {
    if (!query) {
      setResult(undefined);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      void api.taskSearch(query).then(
        (hits) => {
          if (active) setResult({ query, hits });
        },
        () => {
          if (active) setResult({ query, hits: [], failed: true });
        },
      );
    }, 150);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [query]);
  return result?.query === query ? result : undefined;
}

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
  const customShortcuts = useSettingsStore(
    (state) => state.settings.customShortcuts,
  );
  const tasks = useTasksStore((state) => state.tasks);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const recent = useUiStore((state) => state.recentTaskIds);
  const { scope, query } = parsePaletteQuery(input);
  const contentQuery = open && scope === "task" ? query : "";
  const content = useContentSearch(contentQuery);
  const indexedTitles = new Set(
    content?.hits.filter(({ seq }) => seq === null).map(({ taskId }) => taskId),
  );
  const messages =
    content?.hits.flatMap((hit) =>
      hit.seq === null ? [] : [{ ...hit, seq: hit.seq }],
    ) ?? [];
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
  const titleMatches = ranked(candidates, query, (task) => [
    task.title,
    task.provider,
  ]);
  const titleMatchIds = new Set(titleMatches.map(({ id }) => id));
  if (indexedTitles.size) {
    titleMatches.push(
      ...candidates.filter(
        ({ id }) => indexedTitles.has(id) && !titleMatchIds.has(id),
      ),
    );
  }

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
            {(!contentQuery || (content && !content.failed)) && (
              <Command.Empty>没有匹配的结果</Command.Empty>
            )}
            {show("task") && (
              <Command.Group
                heading={query || scope === "task" ? "任务" : "最近任务"}
              >
                {titleMatches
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
            {messages.length > 0 && (
              <Command.Group heading="消息内容">
                {messages.map((hit) => (
                  <Command.Item
                    key={`${hit.taskId}:${hit.seq}`}
                    value={`message:${hit.taskId}:${hit.seq}`}
                    onSelect={() =>
                      run(() =>
                        useUiStore
                          .getState()
                          .selectTaskAtSeq(hit.taskId, hit.seq),
                      )
                    }
                  >
                    <MessageSquare size={14} aria-hidden="true" />
                    <span className="palette-message-result">
                      <strong>{hit.taskTitle}</strong>
                      <small>{hit.snippet}</small>
                    </span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}
            {contentQuery && (!content || content.failed) && (
              <div className="palette-search-status" role="status">
                {content?.failed ? "暂时无法搜索消息内容" : "正在搜索消息内容…"}
              </div>
            )}
            {show("command") && (
              <Command.Group heading="命令">
                {ranked(commands, query, (command) => [
                  command.title,
                  ...(command.keywords ?? []),
                  effectiveShortcut(
                    command.id,
                    command.shortcut,
                    customShortcuts,
                  ) ?? "",
                ]).map((command) => {
                  const activeShortcut = effectiveShortcut(
                    command.id,
                    command.shortcut,
                    customShortcuts,
                  );
                  return (
                    <Command.Item
                      key={command.id}
                      value={`command:${command.id}`}
                      onSelect={() => run(command.run)}
                    >
                      <Terminal size={14} />
                      {command.title}
                      {activeShortcut && <Kbd>{activeShortcut}</Kbd>}
                    </Command.Item>
                  );
                })}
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
              <Kbd>#</Kbd> 任务与消息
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
