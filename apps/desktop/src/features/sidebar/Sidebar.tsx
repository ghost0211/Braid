import {
  Check,
  ChevronRight,
  Columns3,
  FolderPlus,
  ListFilter,
  Plus,
  Search,
  Settings,
} from "lucide-react";
import { useEffect, useState } from "react";
import { addWorkspace, newTask, reportError } from "../../app/actions";
import {
  Button,
  DropdownMenu,
  IconButton,
  Input,
  Kbd,
  ProviderDot,
  ScrollArea,
  Tooltip,
  taskStatusLabels,
} from "../../components/ui";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { TaskRow } from "./TaskRow";
import { groupTasks, pinnedGroupId } from "./task-groups";

function TaskFilters() {
  const filters = useUiStore((state) => state.sidebarFilters);
  const setFilters = useUiStore((state) => state.setSidebarFilters);
  const providers = useProvidersStore((state) => state.providers);
  const tasks = useTasksStore((state) => state.tasks);
  const providerNames = new Map([
    ...tasks.map((task) => [task.provider, task.provider] as const),
    ...providers.map(
      (provider) => [provider.id, provider.displayName || provider.id] as const,
    ),
  ]);
  const active = Boolean(
    filters.status || filters.provider || filters.showArchived,
  );

  return (
    <div className="sidebar-filter">
      <Search size={14} aria-hidden="true" />
      <Input
        aria-label="筛选任务"
        placeholder="筛选任务"
        value={filters.query}
        onChange={(event) => setFilters({ query: event.target.value })}
      />
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <IconButton label="任务筛选选项" data-active={active}>
            <ListFilter size={15} />
          </IconButton>
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end">
          <DropdownMenu.Label className="ui-menu-label">
            Provider
          </DropdownMenu.Label>
          <DropdownMenu.RadioGroup
            value={filters.provider ?? ""}
            onValueChange={(provider) =>
              setFilters({ provider: provider || null })
            }
          >
            <DropdownMenu.RadioItem
              className="ui-menu-item ui-menu-check"
              value=""
            >
              <DropdownMenu.ItemIndicator>
                <Check size={13} />
              </DropdownMenu.ItemIndicator>
              全部 Provider
            </DropdownMenu.RadioItem>
            {[...providerNames].map(([id, name]) => (
              <DropdownMenu.RadioItem
                className="ui-menu-item ui-menu-check"
                value={id}
                key={id}
              >
                <DropdownMenu.ItemIndicator>
                  <Check size={13} />
                </DropdownMenu.ItemIndicator>
                <ProviderDot provider={id} />
                {name}
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
          <DropdownMenu.Separator className="ui-menu-separator" />
          <DropdownMenu.Label className="ui-menu-label">
            状态
          </DropdownMenu.Label>
          <DropdownMenu.RadioGroup
            value={filters.status ?? ""}
            onValueChange={(status) =>
              setFilters({ status: (status || null) as typeof filters.status })
            }
          >
            <DropdownMenu.RadioItem
              className="ui-menu-item ui-menu-check"
              value=""
            >
              <DropdownMenu.ItemIndicator>
                <Check size={13} />
              </DropdownMenu.ItemIndicator>
              全部状态
            </DropdownMenu.RadioItem>
            {Object.entries(taskStatusLabels).map(([value, label]) => (
              <DropdownMenu.RadioItem
                className="ui-menu-item ui-menu-check"
                value={value}
                key={value}
              >
                <DropdownMenu.ItemIndicator>
                  <Check size={13} />
                </DropdownMenu.ItemIndicator>
                {label}
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
          <DropdownMenu.Separator className="ui-menu-separator" />
          <DropdownMenu.CheckboxItem
            className="ui-menu-item ui-menu-check"
            checked={filters.showArchived}
            onCheckedChange={(showArchived) => setFilters({ showArchived })}
          >
            <DropdownMenu.ItemIndicator>
              <Check size={13} />
            </DropdownMenu.ItemIndicator>
            显示归档
          </DropdownMenu.CheckboxItem>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    </div>
  );
}

const providerStatuses = {
  ready: "就绪",
  notInstalled: "未安装",
  notLoggedIn: "未登录",
  error: "异常",
  checking: "检测中",
};

function ProviderIndicators() {
  const providers = useProvidersStore((state) => state.providers);
  const usage = useProvidersStore((state) => state.usage);
  const loadUsage = useProvidersStore((state) => state.loadUsage);

  return (
    <div className="sidebar-providers">
      {providers.map((provider) => {
        const details = (
          <>
            <strong>{provider.displayName || provider.id}</strong>
            <div>
              {providerStatuses[provider.status]}
              {provider.version && ` · ${provider.version}`}
            </div>
            {provider.statusDetail && <div>{provider.statusDetail}</div>}
            {usage[provider.id]?.items.map((item) => (
              <div key={item.label}>
                {item.label}
                {item.usedPercent !== null && ` · 已用 ${item.usedPercent}%`}
                {item.detail && ` · ${item.detail}`}
              </div>
            ))}
          </>
        );
        const refresh = () => {
          if (provider.capabilities.usage)
            void loadUsage(provider.id).catch(() => undefined);
        };
        return (
          <Tooltip key={provider.id} content={details} side="top">
            <button
              type="button"
              className="sidebar-provider"
              aria-label={`${provider.displayName || provider.id} · ${providerStatuses[provider.status]}`}
              onPointerEnter={refresh}
              onFocus={refresh}
            >
              <ProviderDot
                provider={provider.id}
                muted={provider.status !== "ready"}
              />
              <span>{provider.displayName || provider.id}</span>
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

/** Task navigation and workspace groups. */
export function Sidebar() {
  const tasks = useTasksStore((state) => state.tasks);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const {
    selectedTaskId,
    sidebarFilters,
    collapsedGroups,
    selectTask,
    toggleGroup,
    setView,
  } = useUiStore();
  const groups = groupTasks(tasks, workspaces, sidebarFilters);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <aside id="braid-sidebar" className="sidebar" aria-label="任务侧栏">
      <div className="sidebar-full">
        <Button className="sidebar-new" onClick={() => newTask()}>
          <span>
            <Plus size={15} />
            新建任务
          </span>
          <Kbd>Ctrl N</Kbd>
        </Button>
        <TaskFilters />
        <ScrollArea className="sidebar-task-list">
          {groups.map((group) => {
            const expanded =
              group.id === pinnedGroupId || !collapsedGroups.includes(group.id);
            return (
              <section key={group.id} aria-label={group.label}>
                <div className="sidebar-group">
                  {group.id === pinnedGroupId ? (
                    <span>{group.label}</span>
                  ) : (
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => toggleGroup(group.id)}
                    >
                      <ChevronRight size={12} />
                      {group.label}
                    </button>
                  )}
                  {group.workspace && (
                    <IconButton
                      label={`在 ${group.label} 新建任务`}
                      className="sidebar-group-add"
                      onClick={() => newTask(group.id)}
                    >
                      <Plus size={13} />
                    </IconButton>
                  )}
                </div>
                {expanded &&
                  group.tasks.map((task) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      selected={selectedTaskId === task.id}
                      onSelect={() => selectTask(task.id)}
                      now={now}
                    />
                  ))}
              </section>
            );
          })}
          {!groups.length && (
            <p className="sidebar-empty">
              {tasks.length ? "没有匹配的任务" : "暂无任务"}
            </p>
          )}
        </ScrollArea>
        <footer className="sidebar-footer">
          <Button variant="ghost" onClick={() => setView("settings")}>
            <Settings size={13} />
            设置
          </Button>
          <Button variant="ghost" onClick={() => setView("board")}>
            <Columns3 size={13} />
            看板
          </Button>
          <ProviderIndicators />
        </footer>
      </div>
      <nav className="sidebar-rail" aria-label="应用导航">
        <IconButton label="新建任务" onClick={() => newTask()}>
          <Plus size={17} />
        </IconButton>
        <IconButton
          label="添加文件夹"
          onClick={() => {
            void addWorkspace().catch(reportError);
          }}
        >
          <FolderPlus size={17} />
        </IconButton>
        <IconButton label="看板" onClick={() => setView("board")}>
          <Columns3 size={17} />
        </IconButton>
        <IconButton label="设置" onClick={() => setView("settings")}>
          <Settings size={17} />
        </IconButton>
      </nav>
    </aside>
  );
}
