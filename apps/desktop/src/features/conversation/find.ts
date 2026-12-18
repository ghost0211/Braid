import type { ToolOutput } from "@braid/protocol-ts";
import { createContext, useContext, useMemo } from "react";
import type {
  TranscriptItem,
  TranscriptToolItem,
} from "../../stores/transcript";
import type { ConversationRow } from "./rows";
import { userMessageText } from "./turn-timeline";

/**
 * Debounce window between the last keystroke in the find bar and the full
 * transcript scan, so long conversations never block typing.
 */
export const CONVERSATION_FIND_DEBOUNCE_MS = 120;

/**
 * Upper bound of characters scanned per transcript field. Terminal output can
 * grow to hundreds of kilobytes, and scanning that on every keystroke would
 * stall the main thread; the cap keeps `Ctrl+F` responsive on long sessions.
 */
export const MAX_FIND_FIELD_CHARS = 40_000;

/** Which rendered surface a transcript field belongs to. */
export type ConversationFindFieldKind =
  | "user"
  | "agent"
  | "reasoning"
  | "toolTitle"
  | "toolOutput"
  | "file"
  | "plan"
  | "permission"
  | "question"
  | "notice"
  | "error";

/** One searchable text field extracted from a transcript item. */
export interface ConversationFindField {
  /** Stable key shared with the renderer that displays the same text. */
  key: string;
  kind: ConversationFindFieldKind;
  text: string;
}

/** A literal (non-regex) occurrence inside one string. */
export interface LiteralMatch {
  start: number;
  end: number;
}

/** One hit of the find query mapped onto a virtual conversation row. */
export interface ConversationFindMatch extends LiteralMatch {
  /** Globally unique and stable while the query stays the same. */
  key: string;
  itemId: string;
  itemSeq: number;
  field: string;
  fieldKind: ConversationFindFieldKind;
  /** Zero-based occurrence of this hit inside its field text. */
  occurrence: number;
  /** Virtual row index that owns the hit. */
  rowIndex: number;
  rowKey: string;
  /** True when the hit lives inside a collapsed group or grouped step list. */
  grouped: boolean;
  /** Matched substring, used for display and verification. */
  text: string;
}

export interface ConversationFindOptions {
  caseSensitive?: boolean;
}

/**
 * Finds every non-overlapping literal occurrence of `query` in `text`.
 * Matching never builds a RegExp, so characters such as `[(` are safe.
 */
export function findLiteralMatches(
  text: string,
  query: string,
  caseSensitive = false,
): LiteralMatch[] {
  if (!text || !query) return [];
  const needle = caseSensitive ? query : query.toLowerCase();
  if (!needle) return [];
  if (caseSensitive && needle.length > text.length) return [];
  const haystack = caseSensitive ? text : text.toLowerCase();
  const matches: LiteralMatch[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    matches.push({ start: at, end: at + needle.length });
    from = at + needle.length;
  }
  return matches;
}

function toolOutputText(output: ToolOutput | null): string {
  if (!output) return "";
  if ("terminal" in output) return output.terminal.output;
  if ("text" in output) return output.text.text;
  return output.diff.unifiedDiff;
}

/**
 * Mirrors the target text rendered inside a tool summary, without workspace
 * path shortening so the offsets stay aligned with the scanned field.
 */
function toolTargetText(item: TranscriptToolItem): string {
  if (item.toolKind === "execute") {
    if (
      item.input &&
      typeof item.input === "object" &&
      "CommandLine" in item.input &&
      typeof item.input.CommandLine === "string"
    ) {
      return item.input.CommandLine;
    }
    return item.title;
  }
  const location = item.locations[0];
  if (location) return location.path;
  const title = item.title
    .replace(/^File\s+/i, "")
    .replace(/^Search\s+.+?\s+in\s+/i, "");
  return /[/\\]/.test(title) ? title : item.title;
}

function clipped(text: string): string {
  return text.length > MAX_FIND_FIELD_CHARS
    ? text.slice(0, MAX_FIND_FIELD_CHARS)
    : text;
}

/**
 * Extracts the searchable text fields of one transcript item. Fields follow the
 * rendered conversation so a match always points at something the user sees.
 */
export function conversationFindFields(
  item: TranscriptItem,
): ConversationFindField[] {
  const fields: ConversationFindField[] = [];
  const seen = new Set<string>();
  const push = (key: string, kind: ConversationFindFieldKind, text: string) => {
    const value = clipped(text);
    if (!value.trim() || seen.has(value)) return;
    seen.add(value);
    fields.push({ key, kind, text: value });
  };

  switch (item.kind) {
    case "user":
      push("text", "user", userMessageText(item.content));
      break;
    case "agent":
      push("text", "agent", item.text);
      break;
    case "reasoning":
      push("text", "reasoning", item.text);
      break;
    case "tool": {
      push("title", "toolTitle", item.title);
      push("target", "toolTitle", toolTargetText(item));
      if (
        item.toolKind === "subagent" &&
        item.input &&
        typeof item.input === "object"
      ) {
        const inputObj = item.input as Record<string, unknown>;
        const prompt =
          typeof inputObj.prompt === "string"
            ? inputObj.prompt
            : typeof inputObj.Prompt === "string"
              ? inputObj.Prompt
              : null;
        if (prompt) push("prompt", "toolOutput", prompt);
      }
      item.locations.forEach((location, index) => {
        push(`location:${index}`, "file", location.path);
      });
      push("output", "toolOutput", toolOutputText(item.output));
      item.children?.forEach((child, childIndex) => {
        push(`child:${childIndex}:title`, "toolTitle", child.title);
        push(`child:${childIndex}:target`, "toolTitle", toolTargetText(child));
        child.locations.forEach((location, locIndex) => {
          push(
            `child:${childIndex}:location:${locIndex}`,
            "file",
            location.path,
          );
        });
        push(
          `child:${childIndex}:output`,
          "toolOutput",
          toolOutputText(child.output),
        );
      });
      break;
    }
    case "file":
      push("path", "file", item.path);
      break;
    case "plan":
      item.entries.forEach((entry, index) => {
        push(`entry:${index}`, "plan", entry.content);
      });
      break;
    case "permission":
      push("title", "permission", item.title);
      if (item.detail) push("detail", "permission", item.detail);
      item.options.forEach((option, index) => {
        push(`option:${index}`, "permission", option.label);
      });
      break;
    case "question": {
      if (item.title) push("title", "question", item.title);
      let option = 0;
      item.questions.forEach((question, index) => {
        push(`prompt:${index}`, "question", question.prompt);
        if (question.header)
          push(`header:${index}`, "question", question.header);
        for (const entry of question.options) {
          push(`option:${option}`, "question", entry.label);
          option += 1;
        }
      });
      break;
    }
    case "notice":
      push("message", "notice", item.message);
      break;
    case "error":
      push("message", "error", item.message);
      if (item.raw) push("raw", "error", item.raw);
      break;
    case "turnSeparator":
      break;
  }

  return fields;
}

/**
 * Indexes every loaded transcript item against the current virtual row layout
 * and returns all literal query hits in reading order. The result spans the
 * whole `transcript` (not just mounted rows), so `Ctrl+F` reaches history that
 * the virtualizer has not rendered yet.
 */
export function buildConversationFindMatches(
  rows: readonly ConversationRow[],
  query: string,
  options: ConversationFindOptions = {},
): ConversationFindMatch[] {
  const needle = query.trim();
  if (!needle) return [];
  const caseSensitive = options.caseSensitive === true;
  const matches: ConversationFindMatch[] = [];

  rows.forEach((row, rowIndex) => {
    for (const item of row.items) {
      for (const field of conversationFindFields(item)) {
        const hits = findLiteralMatches(field.text, needle, caseSensitive);
        hits.forEach((hit, occurrence) => {
          matches.push({
            key: `${item.id}:${field.key}:${occurrence}`,
            itemId: item.id,
            itemSeq: item.firstSeq ?? item.seq,
            field: field.key,
            fieldKind: field.kind,
            occurrence,
            rowIndex,
            rowKey: row.key,
            grouped: row.grouped,
            start: hit.start,
            end: hit.end,
            text: field.text.slice(hit.start, hit.end),
          });
        });
      }
    }
  });

  return matches;
}

/** One rendered slice of a text field: either plain text or a find hit. */
export interface FindTextSegment {
  text: string;
  match: boolean;
  active: boolean;
}

export interface FindTextHighlight {
  segments: FindTextSegment[];
}

/**
 * Splits `text` into plain/hit segments for React rendering. `activeStart` is
 * the absolute offset of the currently selected match (or `-1`), and `offset`
 * shifts `text` when only a slice of the field is rendered.
 */
export function buildFindSegments(
  text: string,
  matches: readonly LiteralMatch[],
  activeStart = -1,
  offset = 0,
): FindTextSegment[] {
  const segments: FindTextSegment[] = [];
  let cursor = 0;
  for (const match of matches) {
    const start = Math.max(0, match.start);
    const end = Math.min(text.length, match.end);
    if (end <= start || start < cursor) continue;
    if (start > cursor) {
      segments.push({
        text: text.slice(cursor, start),
        match: false,
        active: false,
      });
    }
    segments.push({
      text: text.slice(start, end),
      match: true,
      active: activeStart === offset + start,
    });
    cursor = end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false, active: false });
  }
  return segments;
}

/**
 * Find state shared with every rendered row. Rows recompute local segments from
 * this state instead of trusting stored offsets, so truncated previews never
 * produce misaligned highlights.
 */
export interface ConversationFindHighlightState {
  query: string;
  caseSensitive: boolean;
  activeItemId: string | null;
  activeField: string | null;
  activeStart: number;
}

/** Provided by `ConversationView` whenever the find bar has an active query. */
export const ConversationFindContext =
  createContext<ConversationFindHighlightState | null>(null);

/**
 * Returns highlight segments for one rendered text field, or `null` when the
 * field has no visible hit.
 */
export function useFindTextHighlight(
  itemId: string,
  field: string,
  text: string,
  offset = 0,
): FindTextHighlight | null {
  const state = useContext(ConversationFindContext);
  return useMemo(() => {
    if (!state || !text) return null;
    const matches = findLiteralMatches(text, state.query, state.caseSensitive);
    if (matches.length === 0) return null;
    const activeStart =
      state.activeItemId === itemId && state.activeField === field
        ? state.activeStart
        : -1;
    return { segments: buildFindSegments(text, matches, activeStart, offset) };
  }, [state, itemId, field, text, offset]);
}

const HIT_HIGHLIGHT_NAME = "conversation-find-hit";
const ACTIVE_HIGHLIGHT_NAME = "conversation-find-active";

/**
 * Text surfaces that cannot be marked from React without breaking virtual DOM
 * reconciliation: rendered Markdown and pre-formatted outputs.
 */
const DOM_HIGHLIGHT_SELECTOR =
  ".conversation-agent, .conversation-reasoning-body, .conversation-terminal, .conversation-tool-output";

interface HighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): boolean;
}

type HighlightCtor = new (...ranges: Range[]) => unknown;

function highlightRegistry(): HighlightRegistry | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const registry = css?.highlights;
  return registry && typeof registry.set === "function" ? registry : null;
}

function highlightConstructor(): HighlightCtor | null {
  const ctor = (globalThis as { Highlight?: HighlightCtor }).Highlight;
  return typeof ctor === "function" ? ctor : null;
}

/** True when the host supports CSS Custom Highlight (WebView2 / Chromium). */
export function supportsFindDomHighlight(): boolean {
  return highlightRegistry() !== null && highlightConstructor() !== null;
}

/** Removes every find highlight range from the document. */
export function clearFindDomHighlights(): void {
  const registry = highlightRegistry();
  registry?.delete(HIT_HIGHLIGHT_NAME);
  registry?.delete(ACTIVE_HIGHLIGHT_NAME);
}

export interface FindDomHighlightOptions {
  query: string;
  caseSensitive: boolean;
  /** Virtual row index owning the active match. */
  activeRowIndex?: number | null;
}

function collectRanges(
  container: HTMLElement,
  query: string,
  caseSensitive: boolean,
  target: Range[],
): void {
  const doc = container.ownerDocument;
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = node.nodeValue ?? "";
    for (const hit of findLiteralMatches(value, query, caseSensitive)) {
      const range = doc.createRange();
      range.setStart(node, hit.start);
      range.setEnd(node, hit.end);
      target.push(range);
    }
  }
}

/**
 * Highlights query occurrences inside rendered Markdown containers without
 * mutating the React-managed DOM. Returns the number of highlighted ranges and
 * is a no-op on hosts without the CSS Custom Highlight API.
 */
export function applyFindDomHighlights(
  root: HTMLElement,
  options: FindDomHighlightOptions,
): number {
  const registry = highlightRegistry();
  const Highlight = highlightConstructor();
  const query = options.query.trim();
  if (!registry || !Highlight) return 0;
  if (!query) {
    clearFindDomHighlights();
    return 0;
  }

  const hitRanges: Range[] = [];
  const activeRanges: Range[] = [];
  const rows = root.querySelectorAll<HTMLElement>(".conversation-row");
  for (const row of rows) {
    const containers = row.querySelectorAll<HTMLElement>(
      DOM_HIGHLIGHT_SELECTOR,
    );
    if (containers.length === 0) continue;
    const isActive = Number(row.dataset.index) === options.activeRowIndex;
    const target = isActive ? activeRanges : hitRanges;
    for (const container of containers) {
      collectRanges(container, query, options.caseSensitive, target);
    }
  }

  registry.set(HIT_HIGHLIGHT_NAME, new Highlight(...hitRanges));
  if (activeRanges.length > 0) {
    registry.set(ACTIVE_HIGHLIGHT_NAME, new Highlight(...activeRanges));
  } else {
    registry.delete(ACTIVE_HIGHLIGHT_NAME);
  }
  return hitRanges.length + activeRanges.length;
}
