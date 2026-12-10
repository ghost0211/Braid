import type { SearchHit } from "@braid/protocol-ts";
import { Command } from "cmdk";
import { Folder, MessageSquare, Search, Terminal } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { reportError, selectWorkspace } from "../../app/actions";
import {
  commandSearchFields,
  getCommands,
  matchPalette,
  parsePaletteQuery,
  type Command as RegisteredCommand,
  resolveCommandTitle,
  subscribeCommands,
} from "../../app/commands";
import { effectiveShortcut } from "../../app/shortcuts";
import { Dialog, Kbd, StatusIcon } from "../../components/ui";
import { useI18n } from "../../i18n";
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
  const { locale, t } = useI18n();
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
        <Dialog.Title className="sr-only">{t("palette.title")}</Dialog.Title>
        <Dialog.Description className="sr-only">
          {t("palette.desc")}
        </Dialog.Description>
        <Command shouldFilter={false} label={t("palette.title")}>
          <div className="palette-search">
            <Search size={16} aria-hidden="true" />
            <Command.Input
              value={input}
              onValueChange={setInput}
              placeholder={t("palette.placeholder")}
            />
            <Kbd>Esc</Kbd>
          </div>
          <Command.List className="palette-results">
            {(!contentQuery || (content && !content.failed)) && (
              <Command.Empty>{t("palette.empty")}</Command.Empty>
            )}
            {show("task") && (
              <Command.Group
                heading={
                  query || scope === "task"
                    ? t("palette.group.tasks")
                    : t("palette.group.recentTasks")
                }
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
              <Command.Group heading={t("palette.group.messages")}>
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
                {content?.failed
                  ? t("palette.searchFailed")
                  : t("palette.searching")}
              </div>
            )}
            {show("command") && (
              <Command.Group heading={t("palette.group.commands")}>
                {ranked(commands, query, (command) => [
                  ...commandSearchFields(command),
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
                      <Terminal size={14} aria-hidden="true" />
                      {resolveCommandTitle(command, locale)}
                      {activeShortcut && <Kbd>{activeShortcut}</Kbd>}
                    </Command.Item>
                  );
                })}
              </Command.Group>
            )}
            {show("workspace") && (query || scope === "workspace") && (
              <Command.Group heading={t("palette.group.workspaces")}>
                {ranked(workspaces, query, (workspace) => [
                  workspace.name,
                  workspace.path,
                ]).map((workspace) => (
                  <Command.Item
                    key={workspace.id}
                    value={`workspace:${workspace.id}`}
                    onSelect={() => run(() => selectWorkspace(workspace.id))}
                  >
                    <Folder size={14} aria-hidden="true" />
                    {workspace.name}
                    <span className="palette-path">{workspace.path}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}
          </Command.List>
          <div className="palette-hints">
            <span>
              <Kbd>&gt;</Kbd> {t("palette.hint.commands")}
            </span>
            <span>
              <Kbd>#</Kbd> {t("palette.hint.tasksMessages")}
            </span>
            <span>
              <Kbd>@</Kbd> {t("palette.hint.workspaces")}
            </span>
          </div>
        </Command>
      </Dialog.Content>
    </Dialog.Root>
  );
}
