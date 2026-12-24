import type {
  CommandCategory,
  SlashCommand,
  WorkspaceId,
} from "@braid/protocol-ts";
import { useEffect, useMemo, useState } from "react";
import { t } from "../../i18n";
import { api } from "../../lib/ipc";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";

const FAVORITE_COMMANDS_STORAGE_KEY = "braid:favorite-commands";

const favoriteListeners = new Set<() => void>();

function notifyFavoriteListeners() {
  for (const listener of favoriteListeners) {
    listener();
  }
}

/** Normalizes a skill or slash command name into a bare lowercase lookup key. */
export function normalizeCommandName(name: string): string {
  return name.trim().replace(/^\/+/, "").toLowerCase();
}

/** Reads the persisted favorite skill/command list from `localStorage`. */
export function getFavoriteCommands(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(FAVORITE_COMMANDS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const key = normalizeCommandName(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
    return out;
  } catch {
    return [];
  }
}

/** Returns whether a skill or slash command is currently starred as a favorite. */
export function isFavoriteCommand(name: string): boolean {
  const key = normalizeCommandName(name);
  if (!key) return false;
  return getFavoriteCommands().includes(key);
}

/** Toggles a skill or slash command in `localStorage` favorites and notifies subscribers. */
export function toggleFavoriteCommand(name: string): string[] {
  const key = normalizeCommandName(name);
  if (!key) return getFavoriteCommands();
  const current = getFavoriteCommands();
  const next = current.includes(key)
    ? current.filter((item) => item !== key)
    : [key, ...current];
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(FAVORITE_COMMANDS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota or privacy-mode failures.
    }
  }
  notifyFavoriteListeners();
  return next;
}

/** Subscribes reactively to local favorite skill/command updates. */
export function useFavoriteCommands(): ReadonlySet<string> {
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    favoriteListeners.add(bump);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === FAVORITE_COMMANDS_STORAGE_KEY) {
        bump();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      favoriteListeners.delete(bump);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return useMemo(() => {
    void version;
    return new Set(getFavoriteCommands());
  }, [version]);
}

// Protocol tag prefixes emitted by Rust adapters (ASCII escapes keep UI source free of CJK literals).
const PREFIX_RULES: ReadonlyArray<{
  pattern: RegExp;
  category: CommandCategory;
}> = [
  { pattern: /^\s*\[(?:\u6280\u80fd|skill)\]\s*/i, category: "skill" },
  {
    pattern: /^\s*\[(?:\u6269\u5c55|\u63d2\u4ef6|extension|ext|plugin)\]\s*/i,
    category: "extension",
  },
  { pattern: /^\s*\[(?:\u6a21\u677f|template)\]\s*/i, category: "template" },
  {
    pattern: /^\s*\[(?:\u9879\u76ee|project|repo)\]\s*/i,
    category: "project",
  },
  {
    pattern: /^\s*\[(?:\u5185\u7f6e|builtin|built-in)\]\s*/i,
    category: "builtin",
  },
];

const KNOWN_BUILTIN_COMMANDS = new Set([
  "agents",
  "automation",
  "boost",
  "browser",
  "btw",
  "bug",
  "clear",
  "compact",
  "config",
  "connect",
  "cost",
  "default",
  "details",
  "doctor",
  "editor",
  "exit",
  "export",
  "fork",
  "goal",
  "grill-me",
  "help",
  "hooks",
  "init",
  "learn",
  "login",
  "logout",
  "mcp",
  "memory",
  "mock",
  "model",
  "models",
  "new",
  "opencode",
  "permissions",
  "plan",
  "quit",
  "redo",
  "reload",
  "rename",
  "report",
  "resume",
  "review",
  "schedule",
  "sessions",
  "share",
  "status",
  "teamwork",
  "themes",
  "thinking",
  "undo",
  "vim",
]);

/** Classifies a slash command and strips any recognized protocol prefix tag from its description. */
export function classifySlashCommand(command: SlashCommand): {
  category: CommandCategory;
  cleanDescription: string;
} {
  const rawDesc = command.description.trim();
  for (const rule of PREFIX_RULES) {
    const match = rule.pattern.exec(rawDesc);
    if (match) {
      return {
        category: rule.category,
        cleanDescription: rawDesc.slice(match[0].length).trim(),
      };
    }
  }

  const bare = normalizeCommandName(command.name);
  if (bare.includes("::")) {
    return { category: "skill", cleanDescription: rawDesc };
  }
  if (bare.startsWith("project:") || bare.startsWith("repo:")) {
    return { category: "project", cleanDescription: rawDesc };
  }
  if (
    bare.startsWith("ext:") ||
    bare.startsWith("plugin:") ||
    bare.startsWith("mcp:") ||
    bare.includes(":")
  ) {
    return { category: "extension", cleanDescription: rawDesc };
  }
  if (KNOWN_BUILTIN_COMMANDS.has(bare)) {
    return { category: "builtin", cleanDescription: rawDesc };
  }
  return { category: "skill", cleanDescription: rawDesc };
}

export type CommandSuggestionGroup =
  | "favorites"
  | "skill"
  | "projectExtension"
  | "builtin";

const GROUP_ORDER: Record<CommandSuggestionGroup, number> = {
  favorites: 0,
  skill: 1,
  projectExtension: 2,
  builtin: 3,
};

function groupForCommand(
  category: CommandCategory,
  favorite: boolean,
): CommandSuggestionGroup {
  if (favorite) return "favorites";
  if (category === "skill") return "skill";
  if (category === "builtin") return "builtin";
  return "projectExtension";
}

export function suggestionAt(text: string, caret: number) {
  const before = text.slice(0, caret);
  const after = text.slice(caret);
  const command = /(?:^|\n)[\t ]*\/(?<query>[\p{L}\p{N}_:.-]*)$/u.exec(before);
  if (command?.groups) {
    const { query } = command.groups;
    return {
      kind: "command" as const,
      query,
      start: caret - query.length - 1,
      end: caret + (/^[\p{L}\p{N}_:.-]*/u.exec(after)?.[0].length ?? 0),
    };
  }

  const file =
    /(?:^|[\s([{（【])@(?<query>"[^"\r\n]*|[^\s"@()[\]{}<>，。！？、；：）》,!?;:]*)$/.exec(
      before,
    );
  if (!file?.groups) return null;
  const { query } = file.groups;
  const quoted = query.startsWith('"');
  const suffix = quoted
    ? /^[^"\r\n]*"/
    : /^[^\s"@()[\]{}<>，。！？、；：）》,!?;:]*/;
  return {
    kind: "file" as const,
    query: quoted ? query.slice(1) : query,
    start: caret - query.length - 1,
    end: caret + (suffix.exec(after)?.[0].length ?? 0),
  };
}

export interface Suggestion {
  label: string;
  value: string;
  detail?: string;
  inputHint?: string;
  category?: CommandCategory;
  group?: CommandSuggestionGroup;
  favorite?: boolean;
}

/** Filters, categorizes, and groups slash commands in deterministic group order. */
export function buildCommandSuggestions(
  commands: readonly SlashCommand[],
  query: string,
  favorites: ReadonlySet<string>,
): Suggestion[] {
  const q = query.trim().toLowerCase();
  const ranked = commands.flatMap((command, index) => {
    const label = command.name.startsWith("/")
      ? command.name
      : `/${command.name}`;
    const bare = normalizeCommandName(label);
    const { category, cleanDescription } = classifySlashCommand(command);
    const inputHint = command.inputHint?.trim() || undefined;
    const searchText = [cleanDescription, command.description, inputHint]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

    let rank = -1;
    if (!q || bare.startsWith(q)) {
      rank = 0;
    } else if (bare.includes(q)) {
      rank = 1;
    } else if (searchText.includes(q)) {
      rank = 2;
    }
    if (rank < 0) return [];

    const favorite = favorites.has(bare);
    const group = groupForCommand(category, favorite);
    const option: Suggestion = {
      label,
      value: label,
      detail: cleanDescription || undefined,
      inputHint,
      category,
      group,
      favorite,
    };
    return [{ groupOrder: GROUP_ORDER[group], rank, index, option }];
  });

  ranked.sort(
    (a, b) =>
      a.groupOrder - b.groupOrder || a.rank - b.rank || a.index - b.index,
  );
  return ranked.map(({ option }) => option);
}

function formatFileSuggestion(
  filePath: string,
  additionalPaths: readonly string[],
): Suggestion {
  if (additionalPaths.length > 0) {
    const normalized = filePath.replace(/\\/g, "/");
    const comparable = /^[A-Za-z]:\//.test(normalized)
      ? normalized.toLowerCase()
      : normalized;
    for (const root of additionalPaths) {
      const cleanedRoot = root.trim().replace(/\\/g, "/").replace(/\/+$/, "");
      if (!cleanedRoot) continue;
      const rootKey = /^[A-Za-z]:\//.test(cleanedRoot)
        ? cleanedRoot.toLowerCase()
        : cleanedRoot;
      const prefix = rootKey === "/" ? "/" : `${rootKey}/`;
      if (comparable.startsWith(prefix)) {
        const rel = normalized.slice(prefix.length);
        const rootName = cleanedRoot.split("/").filter(Boolean).at(-1) || "/";
        if (rel) {
          return {
            label: rel,
            value: filePath,
            detail: rootName,
          };
        }
      }
    }
  }
  return { label: filePath, value: filePath };
}

export function useSuggestions(
  workspaceId: WorkspaceId | null,
  trigger: ReturnType<typeof suggestionAt>,
  commands: readonly SlashCommand[],
) {
  const favorites = useFavoriteCommands();
  const hasWorkspace = !isScratchWorkspace(workspaceId);
  const query =
    trigger?.kind === "file" && hasWorkspace
      ? trigger.query.replaceAll("\\", "/")
      : null;
  const [files, setFiles] = useState<{
    query: string;
    workspaceId: WorkspaceId;
    options: Suggestion[];
    error?: string;
  }>();

  useEffect(() => {
    if (query === null || !workspaceId || !hasWorkspace) return;
    let active = true;
    const timeout = window.setTimeout(() => {
      void api.workspaceSearchFiles(workspaceId, query, 12).then(
        (paths) => {
          if (active) {
            const extraPaths =
              useWorkspacesStore
                .getState()
                .workspaces.find((ws) => ws.id === workspaceId)
                ?.additionalPaths ?? [];
            setFiles({
              query,
              workspaceId,
              options: paths.map((path) =>
                formatFileSuggestion(path, extraPaths),
              ),
            });
          }
        },
        () => {
          if (active)
            setFiles({
              query,
              workspaceId,
              options: [],
              error: t("composer.suggestions.searchError"),
            });
        },
      );
    }, 80);
    return () => {
      active = false;
      window.clearTimeout(timeout);
    };
  }, [query, workspaceId, hasWorkspace]);

  if (trigger?.kind === "command") {
    return {
      options: buildCommandSuggestions(commands, trigger.query, favorites),
      pending: false,
      error: undefined,
    };
  }
  if (
    query !== null &&
    files?.query === query &&
    files.workspaceId === workspaceId
  )
    return { options: files.options, pending: false, error: files.error };
  return { options: [], pending: query !== null, error: undefined };
}
