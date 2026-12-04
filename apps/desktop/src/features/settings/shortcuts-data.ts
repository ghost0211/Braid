import type { Command } from "../../app/commands";

export interface ShortcutEntry {
  id: string;
  shortcut: string;
  title: string;
  description: string;
  group: "导航与视图" | "任务切换" | "会话与审批" | "审阅";
  keywords: readonly string[];
}

/**
 * Built-in shortcut reference matching docs/03-ui-design.md Section 6.
 * Merged with dynamically registered commands so newly added shortcuts also appear.
 */
const builtinShortcuts: readonly ShortcutEntry[] = [
  {
    id: "shell.palette",
    shortcut: "Ctrl+K",
    title: "命令面板",
    description: "搜索最近任务、工作区或执行命令",
    group: "导航与视图",
    keywords: ["palette", "search", "command"],
  },
  {
    id: "shell.new-task",
    shortcut: "Ctrl+N",
    title: "新建任务",
    description: "打开新建任务首页",
    group: "导航与视图",
    keywords: ["new", "task"],
  },
  {
    id: "shell.sidebar",
    shortcut: "Ctrl+B",
    title: "折叠侧栏",
    description: "展开或收起左侧任务栏",
    group: "导航与视图",
    keywords: ["sidebar", "rail"],
  },
  {
    id: "shell.right-panel",
    shortcut: "Ctrl+Alt+B",
    title: "折叠右面板",
    description: "展开或收起右侧 Changes / Plan / Files / Info 面板",
    group: "导航与视图",
    keywords: ["right", "panel", "drawer"],
  },
  {
    id: "shell.board",
    shortcut: "Ctrl+Shift+B",
    title: "打开看板",
    description: "切换到并行任务看板视图",
    group: "导航与视图",
    keywords: ["board", "kanban"],
  },
  {
    id: "shell.settings",
    shortcut: "Ctrl+,",
    title: "打开设置",
    description: "进入通用、外观、Provider 与高级设置",
    group: "导航与视图",
    keywords: ["settings", "preferences"],
  },
  {
    id: "nav.task-index",
    shortcut: "Ctrl+1…9",
    title: "切换到第 N 个任务",
    description: "按侧栏顺序快速切换到前 9 个可见任务",
    group: "任务切换",
    keywords: ["switch", "index", "number"],
  },
  {
    id: "nav.recent-cycle",
    shortcut: "Ctrl+Tab / Ctrl+Shift+Tab",
    title: "最近任务前后切换",
    description: "在最近访问的任务之间来回切换",
    group: "任务切换",
    keywords: ["recent", "tab", "cycle"],
  },
  {
    id: "nav.task-adjacent",
    shortcut: "Alt+↑ / Alt+↓",
    title: "上一个 / 下一个任务",
    description: "按侧栏列表顺序移动到相邻任务",
    group: "任务切换",
    keywords: ["prev", "next", "arrow"],
  },
  {
    id: "shell.composer",
    shortcut: "Ctrl+L",
    title: "聚焦输入框",
    description: "将焦点快速移至当前会话输入框",
    group: "会话与审批",
    keywords: ["composer", "input", "focus"],
  },
  {
    id: "session.escape",
    shortcut: "Esc",
    title: "停止任务或关闭浮层",
    description: "运行中首次聚焦停止按钮、连按两次停止；浮层打开时关闭",
    group: "会话与审批",
    keywords: ["cancel", "stop", "close", "escape"],
  },
  {
    id: "approval.quick",
    shortcut: "Y / A / N",
    title: "快速审批",
    description: "审批卡片或收件箱聚焦时：Y 允许、A 总是允许、N 拒绝",
    group: "会话与审批",
    keywords: ["approval", "permission", "allow", "reject"],
  },
  {
    id: "shell.review",
    shortcut: "Ctrl+Shift+R",
    title: "全屏审阅",
    description: "打开全屏改动审阅视图",
    group: "审阅",
    keywords: ["review", "diff"],
  },
  {
    id: "review.file-nav",
    shortcut: "J / K",
    title: "切换审阅文件",
    description: "在全屏审阅视图中切换下一个或上一个改动文件",
    group: "审阅",
    keywords: ["diff", "file", "next", "prev"],
  },
];

/** Builds the complete shortcut list by combining built-in entries with registered commands. */
export function buildShortcutList(
  commands: readonly Command[],
): ShortcutEntry[] {
  const byId = new Map<string, ShortcutEntry>();
  const byShortcut = new Set<string>();
  for (const entry of builtinShortcuts) {
    byId.set(entry.id, entry);
    byShortcut.add(entry.shortcut.toLowerCase());
  }
  for (const command of commands) {
    if (!command.shortcut) continue;
    const existing = byId.get(command.id);
    if (existing) {
      byId.set(command.id, {
        ...existing,
        shortcut: command.shortcut,
        keywords: [...existing.keywords, ...(command.keywords ?? [])],
      });
      continue;
    }
    if (byShortcut.has(command.shortcut.toLowerCase())) continue;
    byShortcut.add(command.shortcut.toLowerCase());
    byId.set(command.id, {
      id: command.id,
      shortcut: command.shortcut,
      title: command.title,
      description: `命令：${command.title}`,
      group: "导航与视图",
      keywords: command.keywords ?? [],
    });
  }
  return [...byId.values()];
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
      entry.group,
      ...entry.keywords,
    ]
      .join(" ")
      .toLocaleLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
