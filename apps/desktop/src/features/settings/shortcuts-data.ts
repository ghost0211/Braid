import type { Command } from "../../app/commands";
import { effectiveShortcut } from "../../app/shortcuts";

export interface ShortcutEntry {
  id: string;
  /** Currently active shortcut (custom override if configured, else defaultShortcut). */
  shortcut: string;
  /** Built-in default shortcut (empty string if unbound by default). */
  defaultShortcut: string;
  /** Whether users can record a custom binding for this entry. */
  customizable: boolean;
  /** Concrete normalized combos occupied by non-customizable range/context entries. */
  reservedCombos?: readonly string[];
  title: string;
  description: string;
  group: "导航与视图" | "任务切换" | "会话与审批" | "审阅";
  keywords: readonly string[];
}

/**
 * Built-in shortcut reference matching docs/03-ui-design.md Section 6.
 * Merged with dynamically registered commands and user custom overrides.
 */
const builtinShortcuts: readonly ShortcutEntry[] = [
  {
    id: "shell.palette",
    shortcut: "Ctrl+K",
    defaultShortcut: "Ctrl+K",
    customizable: true,
    title: "命令面板",
    description: "搜索最近任务、工作区或执行命令",
    group: "导航与视图",
    keywords: ["palette", "search", "command"],
  },
  {
    id: "shell.new-task",
    shortcut: "Ctrl+N",
    defaultShortcut: "Ctrl+N",
    customizable: true,
    title: "新建任务",
    description: "打开新建任务首页",
    group: "导航与视图",
    keywords: ["new", "task"],
  },
  {
    id: "shell.sidebar",
    shortcut: "Ctrl+B",
    defaultShortcut: "Ctrl+B",
    customizable: true,
    title: "折叠侧栏",
    description: "展开或收起左侧任务栏",
    group: "导航与视图",
    keywords: ["sidebar", "rail"],
  },
  {
    id: "shell.right-panel",
    shortcut: "Ctrl+Alt+B",
    defaultShortcut: "Ctrl+Alt+B",
    customizable: true,
    title: "折叠右面板",
    description: "展开或收起右侧 Changes / Plan / Files / Info 面板",
    group: "导航与视图",
    keywords: ["right", "panel", "drawer"],
  },
  {
    id: "shell.board",
    shortcut: "Ctrl+Shift+B",
    defaultShortcut: "Ctrl+Shift+B",
    customizable: true,
    title: "打开看板",
    description: "切换到并行任务看板视图",
    group: "导航与视图",
    keywords: ["board", "kanban"],
  },
  {
    id: "shell.settings",
    shortcut: "Ctrl+,",
    defaultShortcut: "Ctrl+,",
    customizable: true,
    title: "打开设置",
    description: "进入通用、外观、Provider 与高级设置",
    group: "导航与视图",
    keywords: ["settings", "preferences"],
  },
  {
    id: "compare.open",
    shortcut: "",
    defaultShortcut: "",
    customizable: true,
    title: "打开多 Agent 对比",
    description: "进入多 Agent 并排对比视图",
    group: "导航与视图",
    keywords: ["compare", "arena", "对比"],
  },
  {
    id: "compare.new",
    shortcut: "",
    defaultShortcut: "",
    customizable: true,
    title: "新建多 Agent 对比",
    description: "发起新的多 Agent 并排对比任务",
    group: "导航与视图",
    keywords: ["compare", "new", "arena", "新建对比"],
  },
  {
    id: "nav.task-index",
    shortcut: "Ctrl+1…9",
    defaultShortcut: "Ctrl+1…9",
    customizable: false,
    reservedCombos: [
      "Ctrl+1",
      "Ctrl+2",
      "Ctrl+3",
      "Ctrl+4",
      "Ctrl+5",
      "Ctrl+6",
      "Ctrl+7",
      "Ctrl+8",
      "Ctrl+9",
    ],
    title: "切换到第 N 个任务",
    description: "按侧栏顺序快速切换到前 9 个可见任务",
    group: "任务切换",
    keywords: ["switch", "index", "number"],
  },
  {
    id: "nav.recent-cycle",
    shortcut: "Ctrl+Tab / Ctrl+Shift+Tab",
    defaultShortcut: "Ctrl+Tab / Ctrl+Shift+Tab",
    customizable: false,
    reservedCombos: ["Ctrl+Tab", "Ctrl+Shift+Tab"],
    title: "最近任务前后切换",
    description: "在最近访问的任务之间来回切换",
    group: "任务切换",
    keywords: ["recent", "tab", "cycle"],
  },
  {
    id: "nav.task-adjacent",
    shortcut: "Alt+↑ / Alt+↓",
    defaultShortcut: "Alt+↑ / Alt+↓",
    customizable: false,
    reservedCombos: ["Alt+ArrowUp", "Alt+ArrowDown"],
    title: "上一个 / 下一个任务",
    description: "按侧栏列表顺序移动到相邻任务",
    group: "任务切换",
    keywords: ["prev", "next", "arrow"],
  },
  {
    id: "shell.composer",
    shortcut: "Ctrl+L",
    defaultShortcut: "Ctrl+L",
    customizable: true,
    title: "聚焦输入框",
    description: "将焦点快速移至当前会话输入框",
    group: "会话与审批",
    keywords: ["composer", "input", "focus"],
  },
  {
    id: "approvals.inbox",
    shortcut: "",
    defaultShortcut: "",
    customizable: true,
    title: "打开审批收件箱",
    description: "打开所有待审批请求的集中处理浮层",
    group: "会话与审批",
    keywords: ["approval", "inbox", "permission", "审批"],
  },
  {
    id: "session.escape",
    shortcut: "Esc",
    defaultShortcut: "Esc",
    customizable: false,
    reservedCombos: ["Escape"],
    title: "停止任务或关闭浮层",
    description: "运行中首次聚焦停止按钮、连按两次停止；浮层打开时关闭",
    group: "会话与审批",
    keywords: ["cancel", "stop", "close", "escape"],
  },
  {
    id: "approval.quick",
    shortcut: "Y / A / N",
    defaultShortcut: "Y / A / N",
    customizable: false,
    reservedCombos: ["Y", "A", "N"],
    title: "快速审批",
    description: "审批卡片或收件箱聚焦时：Y 允许、A 总是允许、N 拒绝",
    group: "会话与审批",
    keywords: ["approval", "permission", "allow", "reject"],
  },
  {
    id: "shell.review",
    shortcut: "Ctrl+Shift+R",
    defaultShortcut: "Ctrl+Shift+R",
    customizable: true,
    title: "全屏审阅",
    description: "打开全屏改动审阅视图",
    group: "审阅",
    keywords: ["review", "diff"],
  },
  {
    id: "review.file-nav",
    shortcut: "J / K",
    defaultShortcut: "J / K",
    customizable: false,
    reservedCombos: ["J", "K"],
    title: "切换审阅文件",
    description: "在全屏审阅视图中切换下一个或上一个改动文件",
    group: "审阅",
    keywords: ["diff", "file", "next", "prev"],
  },
];

/** Builds the complete shortcut list by combining built-in entries, registered commands, and user overrides. */
export function buildShortcutList(
  commands: readonly Command[],
  customShortcuts: Readonly<Record<string, string>> = {},
): ShortcutEntry[] {
  const byId = new Map<string, ShortcutEntry>();
  for (const entry of builtinShortcuts) {
    const active = entry.customizable
      ? (effectiveShortcut(
          entry.id,
          entry.defaultShortcut || undefined,
          customShortcuts,
        ) ?? "")
      : entry.shortcut;
    byId.set(entry.id, { ...entry, shortcut: active });
  }
  for (const command of commands) {
    const existing = byId.get(command.id);
    if (existing) {
      const nextDefault = command.shortcut ?? existing.defaultShortcut;
      const active = existing.customizable
        ? (effectiveShortcut(
            command.id,
            nextDefault || undefined,
            customShortcuts,
          ) ?? "")
        : existing.shortcut;
      byId.set(command.id, {
        ...existing,
        defaultShortcut: nextDefault,
        shortcut: active,
        keywords: [...existing.keywords, ...(command.keywords ?? [])],
      });
      continue;
    }
    const custom = customShortcuts[command.id]?.trim();
    if (!command.shortcut && !custom) continue;
    const defaultShortcut = command.shortcut ?? "";
    const active =
      effectiveShortcut(
        command.id,
        defaultShortcut || undefined,
        customShortcuts,
      ) ?? "";
    byId.set(command.id, {
      id: command.id,
      shortcut: active,
      defaultShortcut,
      customizable: true,
      title: command.title,
      description: `命令：${command.title}`,
      group: "导航与视图",
      keywords: command.keywords ?? [],
    });
  }
  return [...byId.values()];
}

/**
 * Checks whether `candidate` conflicts with any other entry's effective shortcut
 * (including built-in non-customizable ranges like `Ctrl+1…9` and `Alt+↑/↓`).
 */
export function findShortcutConflict(
  targetId: string,
  candidate: string,
  entries: readonly ShortcutEntry[],
): ShortcutEntry | null {
  const normalized = candidate.trim().toLowerCase();
  if (!normalized) return null;
  for (const entry of entries) {
    if (entry.id === targetId) continue;
    const occupied = entry.reservedCombos
      ? entry.reservedCombos
      : entry.shortcut
        ? entry.shortcut.split(" / ")
        : [];
    if (occupied.some((combo) => combo.trim().toLowerCase() === normalized)) {
      return entry;
    }
  }
  return null;
}

/** Filters shortcut entries by title, description, shortcut keys, group, or keywords. */
export function filterShortcuts(
  entries: readonly ShortcutEntry[],
  query: string,
): ShortcutEntry[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...entries];
  return entries.filter((entry) => {
    const haystack = [
      entry.title,
      entry.description,
      entry.shortcut,
      entry.defaultShortcut,
      entry.group,
      entry.customizable ? "可自定义" : "内置",
      ...entry.keywords,
    ]
      .join(" ")
      .toLocaleLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
