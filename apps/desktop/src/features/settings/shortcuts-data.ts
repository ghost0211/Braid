import {
  type Command,
  commandSearchFields,
  resolveCommandTitle,
} from "../../app/commands";
import { effectiveShortcut } from "../../app/shortcuts";
import { bilingualTerms, type Locale, type MessageKey, t } from "../../i18n";
import { platformShortcut, shortcutLabel } from "../../lib/platform";

export type ShortcutGroupId = "navigation" | "switching" | "session" | "review";

export const shortcutGroupOrder: readonly ShortcutGroupId[] = [
  "navigation",
  "switching",
  "session",
  "review",
];

const groupLabelKeys: Record<ShortcutGroupId, MessageKey> = {
  navigation: "settings.shortcuts.group.navigation",
  switching: "settings.shortcuts.group.switching",
  session: "settings.shortcuts.group.session",
  review: "settings.shortcuts.group.review",
};

export function shortcutGroupLabel(
  group: ShortcutGroupId,
  locale?: Locale,
): string {
  return t(groupLabelKeys[group], undefined, locale);
}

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
  group: ShortcutGroupId;
  keywords: readonly string[];
}

interface BuiltinShortcutSpec {
  id: string;
  defaultShortcut: string;
  customizable: boolean;
  reservedCombos?: readonly string[];
  titleKey: MessageKey;
  descKey: MessageKey;
  group: ShortcutGroupId;
  keywords: readonly string[];
}

/**
 * Built-in shortcut reference matching docs/03-ui-design.md Section 6.
 * Merged with dynamically registered commands and user custom overrides.
 */
const builtinShortcuts: readonly BuiltinShortcutSpec[] = [
  {
    id: "shell.palette",
    defaultShortcut: "Ctrl+K",
    customizable: true,
    titleKey: "settings.shortcuts.item.palette.title",
    descKey: "settings.shortcuts.item.palette.desc",
    group: "navigation",
    keywords: ["palette", "search", "command"],
  },
  {
    id: "shell.new-task",
    defaultShortcut: "Ctrl+N",
    customizable: true,
    titleKey: "settings.shortcuts.item.newTask.title",
    descKey: "settings.shortcuts.item.newTask.desc",
    group: "navigation",
    keywords: ["new", "task"],
  },
  {
    id: "shell.sidebar",
    defaultShortcut: "Ctrl+B",
    customizable: true,
    titleKey: "settings.shortcuts.item.sidebar.title",
    descKey: "settings.shortcuts.item.sidebar.desc",
    group: "navigation",
    keywords: ["sidebar", "rail"],
  },
  {
    id: "shell.right-panel",
    defaultShortcut: "Ctrl+Alt+B",
    customizable: true,
    titleKey: "settings.shortcuts.item.rightPanel.title",
    descKey: "settings.shortcuts.item.rightPanel.desc",
    group: "navigation",
    keywords: ["right", "panel", "drawer"],
  },
  {
    id: "shell.board",
    defaultShortcut: "Ctrl+Shift+B",
    customizable: true,
    titleKey: "settings.shortcuts.item.board.title",
    descKey: "settings.shortcuts.item.board.desc",
    group: "navigation",
    keywords: ["board", "kanban"],
  },
  {
    id: "shell.settings",
    defaultShortcut: "Ctrl+,",
    customizable: true,
    titleKey: "settings.shortcuts.item.settings.title",
    descKey: "settings.shortcuts.item.settings.desc",
    group: "navigation",
    keywords: ["settings", "preferences"],
  },
  {
    id: "compare.open",
    defaultShortcut: "",
    customizable: true,
    titleKey: "settings.shortcuts.item.compareOpen.title",
    descKey: "settings.shortcuts.item.compareOpen.desc",
    group: "navigation",
    keywords: ["compare", "arena"],
  },
  {
    id: "compare.new",
    defaultShortcut: "",
    customizable: true,
    titleKey: "settings.shortcuts.item.compareNew.title",
    descKey: "settings.shortcuts.item.compareNew.desc",
    group: "navigation",
    keywords: ["compare", "new", "arena"],
  },
  {
    id: "nav.task-index",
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
    titleKey: "settings.shortcuts.item.taskIndex.title",
    descKey: "settings.shortcuts.item.taskIndex.desc",
    group: "switching",
    keywords: ["switch", "index", "number"],
  },
  {
    id: "nav.recent-cycle",
    defaultShortcut: "Ctrl+Tab / Ctrl+Shift+Tab",
    customizable: false,
    reservedCombos: ["Ctrl+Tab", "Ctrl+Shift+Tab"],
    titleKey: "settings.shortcuts.item.recentCycle.title",
    descKey: "settings.shortcuts.item.recentCycle.desc",
    group: "switching",
    keywords: ["recent", "tab", "cycle"],
  },
  {
    id: "nav.task-adjacent",
    defaultShortcut: "Alt+↑ / Alt+↓",
    customizable: false,
    reservedCombos: ["Alt+ArrowUp", "Alt+ArrowDown"],
    titleKey: "settings.shortcuts.item.taskAdjacent.title",
    descKey: "settings.shortcuts.item.taskAdjacent.desc",
    group: "switching",
    keywords: ["prev", "next", "arrow"],
  },
  {
    id: "shell.composer",
    defaultShortcut: "Ctrl+L",
    customizable: true,
    titleKey: "settings.shortcuts.item.composer.title",
    descKey: "settings.shortcuts.item.composer.desc",
    group: "session",
    keywords: ["composer", "input", "focus"],
  },
  {
    id: "approvals.inbox",
    defaultShortcut: "",
    customizable: true,
    titleKey: "settings.shortcuts.item.approvalsInbox.title",
    descKey: "settings.shortcuts.item.approvalsInbox.desc",
    group: "session",
    keywords: ["approval", "inbox", "permission"],
  },
  {
    id: "session.escape",
    defaultShortcut: "Esc",
    customizable: false,
    reservedCombos: ["Escape"],
    titleKey: "settings.shortcuts.item.escape.title",
    descKey: "settings.shortcuts.item.escape.desc",
    group: "session",
    keywords: ["cancel", "stop", "close", "escape"],
  },
  {
    id: "approval.quick",
    defaultShortcut: "Y / A / N",
    customizable: false,
    reservedCombos: ["Y", "A", "N"],
    titleKey: "settings.shortcuts.item.approvalQuick.title",
    descKey: "settings.shortcuts.item.approvalQuick.desc",
    group: "session",
    keywords: ["approval", "permission", "allow", "reject"],
  },
  {
    id: "shell.review",
    defaultShortcut: "Ctrl+Shift+R",
    customizable: true,
    titleKey: "settings.shortcuts.item.review.title",
    descKey: "settings.shortcuts.item.review.desc",
    group: "review",
    keywords: ["review", "diff"],
  },
  {
    id: "review.file-nav",
    defaultShortcut: "J / K",
    customizable: false,
    reservedCombos: ["J", "K"],
    titleKey: "settings.shortcuts.item.reviewFileNav.title",
    descKey: "settings.shortcuts.item.reviewFileNav.desc",
    group: "review",
    keywords: ["diff", "file", "next", "prev"],
  },
];

/** Builds the complete shortcut list by combining built-in entries, registered commands, and user overrides. */
export function buildShortcutList(
  commands: readonly Command[],
  customShortcuts: Readonly<Record<string, string>> = {},
  locale?: Locale,
): ShortcutEntry[] {
  const byId = new Map<string, ShortcutEntry>();
  for (const spec of builtinShortcuts) {
    const binding = platformShortcut(spec.defaultShortcut);
    const active = spec.customizable
      ? (effectiveShortcut(spec.id, binding || undefined, customShortcuts) ??
        "")
      : binding;
    byId.set(spec.id, {
      id: spec.id,
      shortcut: active,
      defaultShortcut: binding,
      customizable: spec.customizable,
      reservedCombos: spec.reservedCombos?.map(platformShortcut),
      title: t(spec.titleKey, undefined, locale),
      description: t(spec.descKey, undefined, locale),
      group: spec.group,
      keywords: [
        ...bilingualTerms(
          spec.titleKey,
          spec.descKey,
          groupLabelKeys[spec.group],
        ),
        ...spec.keywords,
      ],
    });
  }
  for (const command of commands) {
    const existing = byId.get(command.id);
    if (existing) {
      const nextDefault = platformShortcut(
        command.shortcut ?? existing.defaultShortcut,
      );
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
        keywords: [...existing.keywords, ...commandSearchFields(command)],
      });
      continue;
    }
    const custom = customShortcuts[command.id]?.trim();
    if (!command.shortcut && !custom) continue;
    const defaultShortcut = platformShortcut(command.shortcut ?? "");
    const active =
      effectiveShortcut(
        command.id,
        defaultShortcut || undefined,
        customShortcuts,
      ) ?? "";
    const resolvedTitle = resolveCommandTitle(command, locale);
    byId.set(command.id, {
      id: command.id,
      shortcut: active,
      defaultShortcut,
      customizable: true,
      title: resolvedTitle,
      description: t(
        "settings.shortcuts.commandDesc",
        { title: resolvedTitle },
        locale,
      ),
      group: "navigation",
      keywords: commandSearchFields(command),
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

/** Filters shortcut entries by bilingual title, description, shortcut keys, group, or keywords. */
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
      shortcutLabel(entry.shortcut),
      entry.defaultShortcut,
      ...bilingualTerms(groupLabelKeys[entry.group]),
      ...(entry.customizable
        ? bilingualTerms("settings.shortcuts.customizable")
        : bilingualTerms("settings.shortcuts.builtin")),
      ...entry.keywords,
    ]
      .join(" ")
      .toLocaleLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
