import { groupTasks } from "../features/sidebar/task-groups";
import { useSettingsStore } from "../stores/settings";
import { useTasksStore } from "../stores/tasks";
import { drawerMediaQuery, railMediaQuery, useUiStore } from "../stores/ui";
import { useWorkspacesStore } from "../stores/workspaces";
import { addWorkspace, newTask, reportError } from "./actions";
import { getCommands, registerCommand } from "./commands";

function shortcutFor(event: KeyboardEvent) {
  return [
    event.ctrlKey && "Ctrl",
    event.altKey && "Alt",
    event.shiftKey && "Shift",
    event.metaKey && "Meta",
    event.key,
  ]
    .filter(Boolean)
    .join("+")
    .toLowerCase();
}

function visibleTasks() {
  const { sidebarFilters, collapsedGroups } = useUiStore.getState();
  return groupTasks(
    useTasksStore.getState().tasks,
    useWorkspacesStore.getState().workspaces,
    sidebarFilters,
  )
    .filter((group) => !collapsedGroups.includes(group.id))
    .flatMap((group) => group.tasks);
}

function focusComposer() {
  document
    .querySelector<HTMLElement>(
      "[data-braid-composer-input], [data-braid-composer] textarea, [data-braid-composer] [contenteditable='true']",
    )
    ?.focus();
}

function registerShellCommands() {
  const ui = useUiStore.getState();
  const settings = useSettingsStore.getState();
  return [
    registerCommand({
      id: "shell.palette",
      title: "打开命令面板",
      shortcut: "Ctrl+K",
      run: () => ui.setPaletteOpen(true),
    }),
    registerCommand({
      id: "shell.new-task",
      title: "新建任务",
      keywords: ["new task"],
      shortcut: "Ctrl+N",
      run: () => newTask(),
    }),
    registerCommand({
      id: "shell.sidebar",
      title: "切换任务侧栏",
      keywords: ["sidebar"],
      shortcut: "Ctrl+B",
      run: ui.toggleSidebar,
    }),
    registerCommand({
      id: "shell.right-panel",
      title: "切换右面板",
      keywords: ["right panel"],
      shortcut: "Ctrl+Alt+B",
      run: ui.toggleRightPanel,
    }),
    registerCommand({
      id: "shell.board",
      title: "打开看板",
      keywords: ["board"],
      shortcut: "Ctrl+Shift+B",
      run: () => ui.setView("board"),
    }),
    registerCommand({
      id: "shell.review",
      title: "全屏审阅",
      keywords: ["review", "diff"],
      shortcut: "Ctrl+Shift+R",
      run: () => ui.setView("review"),
    }),
    registerCommand({
      id: "shell.composer",
      title: "聚焦输入框",
      keywords: ["focus composer"],
      shortcut: "Ctrl+L",
      run: focusComposer,
    }),
    registerCommand({
      id: "shell.settings",
      title: "打开设置",
      keywords: ["settings"],
      shortcut: "Ctrl+,",
      run: () => ui.setView("settings"),
    }),
    registerCommand({
      id: "shell.add-workspace",
      title: "添加工作区文件夹",
      keywords: ["workspace", "folder"],
      run: addWorkspace,
    }),
    registerCommand({
      id: "shell.theme-dark",
      title: "切换深色主题",
      keywords: ["dark theme"],
      run: () => settings.setTheme("dark"),
    }),
    registerCommand({
      id: "shell.theme-light",
      title: "切换浅色主题",
      keywords: ["light theme"],
      run: () => settings.setTheme("light"),
    }),
    registerCommand({
      id: "shell.theme-system",
      title: "主题跟随系统",
      keywords: ["system theme"],
      run: () => settings.setTheme("system"),
    }),
    registerCommand({
      id: "shell.density-compact",
      title: "切换紧凑密度",
      keywords: ["compact density"],
      run: () => settings.setDensity("compact"),
    }),
    registerCommand({
      id: "shell.density-comfortable",
      title: "切换舒适密度",
      keywords: ["comfortable density"],
      run: () => settings.setDensity("comfortable"),
    }),
  ];
}

/** Registers shell actions and dispatches app-wide keyboard shortcuts. */
export function bindShortcuts() {
  const dispose = registerShellCommands();
  let recentCycle: string[] = [];
  let stop: { id: string; at: number } | undefined;

  function resetCycle(event?: KeyboardEvent) {
    if (!event || event.key === "Control") recentCycle = [];
  }

  function keydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return;
    const key = shortcutFor(event);
    const ui = useUiStore.getState();
    const closePalette = key === "ctrl+k" && ui.paletteOpen;
    if (closePalette) {
      event.preventDefault();
      ui.setPaletteOpen(false);
      return;
    }
    if (
      ui.paletteOpen ||
      document.querySelector(
        '[role="dialog"][data-state="open"], [role="menu"][data-state="open"]',
      )
    )
      return;

    const command = getCommands().find(
      (command) => command.shortcut?.toLowerCase() === key,
    );
    if (command) {
      event.preventDefault();
      if (!event.repeat)
        void Promise.resolve().then(command.run).catch(reportError);
      return;
    }

    if (/^ctrl\+[1-9]$/.test(key)) {
      event.preventDefault();
      const task = visibleTasks()[Number(event.key) - 1];
      if (task) ui.selectTask(task.id);
    } else if (key === "alt+arrowup" || key === "alt+arrowdown") {
      event.preventDefault();
      const tasks = visibleTasks();
      const delta = key === "alt+arrowup" ? -1 : 1;
      const current = tasks.findIndex((task) => task.id === ui.selectedTaskId);
      const task =
        tasks[
          current < 0 ? (delta < 0 ? tasks.length - 1 : 0) : current + delta
        ];
      if (task) ui.selectTask(task.id);
    } else if (key === "ctrl+tab" || key === "ctrl+shift+tab") {
      event.preventDefault();
      const available = new Set(
        useTasksStore.getState().tasks.map((task) => task.id),
      );
      if (!recentCycle.length)
        recentCycle = ui.recentTaskIds.filter((id) => available.has(id));
      if (recentCycle.length < 2) return;
      const index = recentCycle.indexOf(ui.selectedTaskId ?? "");
      const delta = event.shiftKey ? -1 : 1;
      ui.selectTask(
        recentCycle[(index + delta + recentCycle.length) % recentCycle.length],
      );
    } else if (key === "escape" && !event.repeat) {
      if (
        ui.rightPanelOpen &&
        ui.view === "main" &&
        window.matchMedia?.(drawerMediaQuery).matches
      ) {
        ui.toggleRightPanel();
        return;
      }
      if (ui.sidebarMobileOpen && window.matchMedia?.(railMediaQuery).matches) {
        ui.toggleSidebar();
        return;
      }
      const tasks = useTasksStore.getState();
      const task = tasks.tasks.find((item) => item.id === ui.selectedTaskId);
      const button = document.querySelector<HTMLElement>("[data-braid-stop]");
      if (ui.view !== "main" || !task || task.status !== "running" || !button)
        return;
      event.preventDefault();
      const now = Date.now();
      if (stop?.id === task.id && now - stop.at <= 1200) {
        stop = undefined;
        void tasks.cancel(task.id).catch(reportError);
      } else {
        button.focus();
        stop = { id: task.id, at: now };
      }
    }
  }

  const onBlur = () => resetCycle();
  window.addEventListener("keydown", keydown);
  window.addEventListener("keyup", resetCycle);
  window.addEventListener("blur", onBlur);
  return () => {
    window.removeEventListener("keydown", keydown);
    window.removeEventListener("keyup", resetCycle);
    window.removeEventListener("blur", onBlur);
    for (const unregister of dispose) unregister();
  };
}
