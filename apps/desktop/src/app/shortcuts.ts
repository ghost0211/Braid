import { toast } from "../components/ui";
import { groupTasks } from "../features/sidebar/task-groups";
import { t, zhCN } from "../i18n";
import { isMac, platformShortcut } from "../lib/platform";
import { useSettingsStore } from "../stores/settings";
import { useSkinsStore } from "../stores/skins";
import { useTasksStore } from "../stores/tasks";
import { useUiStore } from "../stores/ui";
import { useWorkspacesStore } from "../stores/workspaces";
import { addWorkspace, newTask, reportError } from "./actions";
import {
  DRAWER_MEDIA_QUERY,
  isNarrowViewport,
  isSidebarAutoCollapsedForRightPanel,
} from "./breakpoints";
import { getCommands, registerCommand } from "./commands";

const MODIFIER_ONLY_KEYS = new Set([
  "Control",
  "Shift",
  "Alt",
  "Meta",
  "AltGraph",
  "OS",
  "Dead",
  "Process",
  "Unidentified",
]);

const BARE_FORBIDDEN_KEYS = new Set([
  "Escape",
  "Esc",
  "Enter",
  "Tab",
  "Backspace",
]);

/**
 * Normalizes a KeyboardEvent into a canonical shortcut display string (e.g. `Ctrl+Shift+K`,
 * `Ctrl+,`, `Alt+ArrowUp`, `F2`), or returns `null` if the key press is not a valid custom
 * shortcut binding (bare modifier keys, bare Escape/Enter/Tab/Backspace, or keys without at
 * least one primary modifier Ctrl/Alt/Meta unless F1-F12).
 */
export function normalizeKeyEventToShortcut(
  event: KeyboardEvent,
): string | null {
  // Option can compose a non-Latin character, e.g. ⌥B sends ∫.
  const rawKey =
    isMac && event.altKey && /^Key[A-Z]$/.test(event.code)
      ? event.code.slice(3)
      : event.key;
  if (!rawKey || MODIFIER_ONLY_KEYS.has(rawKey)) {
    return null;
  }

  const isFunctionKey = /^F([1-9]|1[0-2])$/i.test(rawKey);
  const hasPrimaryModifier = event.ctrlKey || event.altKey || event.metaKey;

  if (!hasPrimaryModifier && !isFunctionKey) {
    return null;
  }
  if (!hasPrimaryModifier && BARE_FORBIDDEN_KEYS.has(rawKey)) {
    return null;
  }

  let normalizedKey: string;
  if (rawKey.length === 1) {
    if (/^[a-z]$/i.test(rawKey)) {
      normalizedKey = rawKey.toUpperCase();
    } else if (rawKey === " ") {
      normalizedKey = "Space";
    } else {
      normalizedKey = rawKey;
    }
  } else if (isFunctionKey) {
    normalizedKey = rawKey.toUpperCase();
  } else if (rawKey === "Esc") {
    normalizedKey = "Escape";
  } else {
    normalizedKey = rawKey;
  }

  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (event.metaKey) parts.push("Meta");
  parts.push(normalizedKey);
  return parts.join("+");
}

/**
 * Resolves the active shortcut for a command, honoring a non-empty user override from
 * `settings.customShortcuts` before falling back to the command's default shortcut.
 */
export function effectiveShortcut(
  commandId: string,
  defaultShortcut: string | undefined,
  customShortcuts?: Readonly<Record<string, string>>,
): string | undefined {
  const custom = customShortcuts?.[commandId]?.trim();
  if (custom) return custom;
  return platformShortcut(defaultShortcut?.trim() ?? "") || undefined;
}

function shortcutFor(event: KeyboardEvent) {
  const normalized = normalizeKeyEventToShortcut(event);
  if (normalized) return normalized.toLowerCase();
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
      title: zhCN["command.palette"],
      titleKey: "command.palette",
      keywords: ["palette", "command", "search"],
      shortcut: "Ctrl+K",
      run: () => ui.setPaletteOpen(true),
    }),
    registerCommand({
      id: "shell.new-task",
      title: zhCN["command.newTask"],
      titleKey: "command.newTask",
      keywords: ["new task", "new chat"],
      shortcut: "Ctrl+N",
      run: () => newTask(),
    }),
    registerCommand({
      id: "shell.sidebar",
      title: zhCN["command.sidebar"],
      titleKey: "command.sidebar",
      keywords: ["sidebar"],
      shortcut: "Ctrl+B",
      run: ui.toggleSidebar,
    }),
    registerCommand({
      id: "shell.right-panel",
      title: zhCN["command.rightPanel"],
      titleKey: "command.rightPanel",
      keywords: ["right panel"],
      shortcut: "Ctrl+Alt+B",
      run: ui.toggleRightPanel,
    }),
    registerCommand({
      id: "shell.board",
      title: zhCN["command.board"],
      titleKey: "command.board",
      keywords: ["board", "kanban"],
      shortcut: "Ctrl+Shift+B",
      run: () => ui.setView("board"),
    }),
    registerCommand({
      id: "shell.review",
      title: zhCN["command.review"],
      titleKey: "command.review",
      keywords: ["review", "diff"],
      shortcut: "Ctrl+Shift+R",
      run: () => ui.setView("review"),
    }),
    registerCommand({
      id: "shell.composer",
      title: zhCN["command.composer"],
      titleKey: "command.composer",
      keywords: ["focus composer", "input"],
      shortcut: "Ctrl+L",
      run: focusComposer,
    }),
    registerCommand({
      id: "shell.settings",
      title: zhCN["command.settings"],
      titleKey: "command.settings",
      keywords: ["settings", "preferences", "language", "locale"],
      shortcut: "Ctrl+,",
      run: () => ui.setView("settings"),
    }),
    registerCommand({
      id: "shell.add-workspace",
      title: zhCN["command.addWorkspace"],
      titleKey: "command.addWorkspace",
      keywords: ["workspace", "folder", "project"],
      run: addWorkspace,
    }),
    registerCommand({
      id: "shell.theme-dark",
      title: zhCN["command.themeDark"],
      titleKey: "command.themeDark",
      keywords: ["dark theme"],
      run: () => {
        const locked = useSkinsStore.getState().lockedPolarity;
        if (locked && locked !== "dark") {
          toast(t("nav.themeLockedLight"));
          return;
        }
        return settings.setTheme("dark");
      },
    }),
    registerCommand({
      id: "shell.theme-light",
      title: zhCN["command.themeLight"],
      titleKey: "command.themeLight",
      keywords: ["light theme"],
      run: () => {
        const locked = useSkinsStore.getState().lockedPolarity;
        if (locked && locked !== "light") {
          toast(t("nav.themeLockedDark"));
          return;
        }
        return settings.setTheme("light");
      },
    }),
    registerCommand({
      id: "shell.theme-system",
      title: zhCN["command.themeSystem"],
      titleKey: "command.themeSystem",
      keywords: ["system theme"],
      run: () => {
        const locked = useSkinsStore.getState().lockedPolarity;
        if (locked) {
          toast(
            t(
              locked === "dark"
                ? "nav.themeLockedDark"
                : "nav.themeLockedLight",
            ),
          );
          return;
        }
        return settings.setTheme("system");
      },
    }),
    registerCommand({
      id: "shell.density-compact",
      title: zhCN["command.densityCompact"],
      titleKey: "command.densityCompact",
      keywords: ["compact density"],
      run: () => settings.setDensity("compact"),
    }),
    registerCommand({
      id: "shell.density-comfortable",
      title: zhCN["command.densityComfortable"],
      titleKey: "command.densityComfortable",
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
    if (document.querySelector('[data-braid-recording-shortcut="true"]')) {
      return;
    }
    const key = shortcutFor(event);
    const ui = useUiStore.getState();
    const customShortcuts =
      useSettingsStore.getState().settings.customShortcuts;
    const paletteCommand = getCommands().find(
      (cmd) => cmd.id === "shell.palette",
    );
    const paletteKey = effectiveShortcut(
      "shell.palette",
      paletteCommand?.shortcut ?? "Ctrl+K",
      customShortcuts,
    )?.toLowerCase();
    const closePalette = Boolean(
      paletteKey && key === paletteKey && ui.paletteOpen,
    );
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
      (cmd) =>
        effectiveShortcut(
          cmd.id,
          cmd.shortcut,
          customShortcuts,
        )?.toLowerCase() === key,
    );
    if (command) {
      event.preventDefault();
      if (!event.repeat)
        void Promise.resolve().then(command.run).catch(reportError);
      return;
    }

    if ((isMac ? /^meta\+[1-9]$/ : /^ctrl\+[1-9]$/).test(key)) {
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
        window.matchMedia?.(DRAWER_MEDIA_QUERY).matches
      ) {
        ui.toggleRightPanel();
        return;
      }
      if (
        ui.sidebarMobileOpen &&
        (isNarrowViewport() ||
          isSidebarAutoCollapsedForRightPanel(
            ui.view === "main" &&
              ui.rightPanelOpen &&
              Boolean(ui.selectedTaskId),
            window.innerWidth,
          ))
      ) {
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
