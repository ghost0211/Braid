import { jumpToNextAttentionTask } from "../features/approvals/inbox-items";
import { NEXT_ATTENTION_SHORTCUT } from "../features/approvals/shortcuts";
import { bilingualTerms, type Locale, type MessageKey, t, zhCN } from "../i18n";

export type Command = {
  id: string;
  title: string;
  titleKey?: MessageKey;
  keywords?: readonly string[];
  shortcut?: string;
  run: () => unknown;
};

/** Resolves a command's localized display title. */
export function resolveCommandTitle(command: Command, locale?: Locale): string {
  return command.titleKey
    ? t(command.titleKey, undefined, locale)
    : command.title;
}

/** Returns bilingual searchable terms for a command (both zh-CN and en when titleKey is set). */
export function commandSearchFields(command: Command): string[] {
  return [
    command.title,
    ...(command.titleKey ? bilingualTerms(command.titleKey) : []),
    ...(command.keywords ?? []),
  ];
}

const commands = new Map<string, Command>();
const listeners = new Set<() => void>();
let snapshot: readonly Command[] = [];

function publish() {
  snapshot = [...commands.values()];
  for (const listener of listeners) listener();
}

/** Registers a command and returns the cleanup to use in a feature effect. */
export function registerCommand(command: Command): () => void {
  if (commands.has(command.id))
    throw new Error(`Command already registered: ${command.id}`);
  commands.set(command.id, command);
  publish();
  return () => {
    if (commands.get(command.id) !== command) return;
    commands.delete(command.id);
    publish();
  };
}

export function subscribeCommands(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCommands() {
  return snapshot;
}

export const NEXT_ATTENTION_COMMAND_ID = "attention.next";

/** Command definition for jumping to the next highest-priority task needing attention. */
export const nextAttentionCommand: Command = {
  id: NEXT_ATTENTION_COMMAND_ID,
  title: zhCN["attention.command.next"],
  titleKey: "attention.command.next",
  keywords: [
    "attention",
    "action",
    "inbox",
    "next",
    "pending",
    "approval",
    "question",
    "failed",
    "stalled",
    "todo",
    ...bilingualTerms("attention.title", "approvals.inboxTitle"),
  ],
  shortcut: NEXT_ATTENTION_SHORTCUT,
  run: () => jumpToNextAttentionTask(),
};

let nextAttentionRefs = 0;
let disposeNextAttention: (() => void) | null = null;

/** Ref-counted registration for the global jump-to-next-attention command. */
export function registerNextAttentionCommand(): () => void {
  nextAttentionRefs += 1;
  if (nextAttentionRefs === 1 && !commands.has(NEXT_ATTENTION_COMMAND_ID)) {
    disposeNextAttention = registerCommand(nextAttentionCommand);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    nextAttentionRefs = Math.max(0, nextAttentionRefs - 1);
    if (nextAttentionRefs === 0 && disposeNextAttention) {
      const stop = disposeNextAttention;
      disposeNextAttention = null;
      stop();
    }
  };
}

export type SearchScope = "all" | "command" | "task" | "workspace";

/** Reads the optional palette scope prefix. */
export function parsePaletteQuery(input: string): {
  scope: SearchScope;
  query: string;
} {
  const text = input.trim();
  const scopes: Record<string, SearchScope> = {
    ">": "command",
    "#": "task",
    "@": "workspace",
  };
  const scope = scopes[text[0]];
  return scope
    ? { scope, query: text.slice(1).trim() }
    : { scope: "all", query: text };
}

/** Scores contiguous matches above ordered subsequences for every query word. */
export function matchPalette(query: string, ...fields: string[]): number {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const values = fields.map((field) => field.toLocaleLowerCase());
  let score = 1;
  for (const word of words) {
    let best = 0;
    for (const value of values) {
      const index = value.indexOf(word);
      if (index >= 0) {
        best = Math.max(best, 4 + Number(index === 0) + Number(value === word));
        continue;
      }
      let from = 0;
      for (const character of word) {
        const next = value.indexOf(character, from);
        if (next < 0) {
          from = 0;
          break;
        }
        from = next + character.length;
      }
      if (from) best = Math.max(best, 1);
    }
    if (!best) return 0;
    score += best;
  }
  return score;
}
