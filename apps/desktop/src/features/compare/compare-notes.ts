/** Local persistence for per-candidate star ratings and evaluation notes. */

export interface CompareCandidateNote {
  rating: number | null;
  note: string;
}

export type CompareNotesMap = Record<string, CompareCandidateNote>;

export const COMPARE_NOTES_STORAGE_KEY = "braid-compare-notes-v1";
const MAX_NOTE_LENGTH = 500;

type StoredNotes = Record<string, CompareNotesMap>;

function emptyNote(): CompareCandidateNote {
  return { rating: null, note: "" };
}

function sanitizeRating(value: unknown): number | null {
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 5
  ) {
    return value;
  }
  return null;
}

function sanitizeNoteText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.slice(0, MAX_NOTE_LENGTH);
}

function sanitizeNote(raw: unknown): CompareCandidateNote {
  if (!raw || typeof raw !== "object") return emptyNote();
  const record = raw as Record<string, unknown>;
  return {
    rating: sanitizeRating(record.rating),
    note: sanitizeNoteText(record.note),
  };
}

function readAllNotes(): StoredNotes {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(COMPARE_NOTES_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: StoredNotes = {};
    for (const [comparisonId, rawEntries] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (
        !comparisonId ||
        !rawEntries ||
        typeof rawEntries !== "object" ||
        Array.isArray(rawEntries)
      ) {
        continue;
      }
      const entries: CompareNotesMap = {};
      for (const [taskId, rawNote] of Object.entries(
        rawEntries as Record<string, unknown>,
      )) {
        if (!taskId) continue;
        const note = sanitizeNote(rawNote);
        if (note.rating === null && note.note.trim().length === 0) continue;
        entries[taskId] = note;
      }
      if (Object.keys(entries).length > 0) {
        result[comparisonId] = entries;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writeAllNotes(notes: StoredNotes): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(COMPARE_NOTES_STORAGE_KEY, JSON.stringify(notes));
  } catch {
    /* Storage may be unavailable or full. */
  }
}

/** Loads all candidate ratings and notes for one comparison (safe on corrupt storage). */
export function loadCompareNotes(comparisonId: string): CompareNotesMap {
  if (!comparisonId) return {};
  const all = readAllNotes();
  const entries = all[comparisonId];
  if (!entries) return {};
  const copy: CompareNotesMap = {};
  for (const [taskId, note] of Object.entries(entries)) {
    copy[taskId] = { ...note };
  }
  return copy;
}

/** Loads one candidate's note, defaulting to an unrated empty note. */
export function loadCompareNote(
  comparisonId: string,
  taskId: string,
): CompareCandidateNote {
  return loadCompareNotes(comparisonId)[taskId] ?? emptyNote();
}

/** Persists one candidate's rating/note under `comparisonId + taskId`. */
export function saveCompareNote(
  comparisonId: string,
  taskId: string,
  note: CompareCandidateNote,
): CompareCandidateNote {
  if (!comparisonId || !taskId) return emptyNote();
  const sanitized = sanitizeNote(note);
  const all = readAllNotes();
  const entries = { ...(all[comparisonId] ?? {}) };
  if (sanitized.rating === null && sanitized.note.trim().length === 0) {
    delete entries[taskId];
  } else {
    entries[taskId] = sanitized;
  }
  if (Object.keys(entries).length === 0) {
    delete all[comparisonId];
  } else {
    all[comparisonId] = entries;
  }
  writeAllNotes(all);
  return sanitized;
}

/** Removes one candidate's note inside a comparison. */
export function deleteCompareNote(comparisonId: string, taskId: string): void {
  if (!comparisonId || !taskId) return;
  const all = readAllNotes();
  const entries = all[comparisonId];
  if (!entries || !(taskId in entries)) return;
  delete entries[taskId];
  if (Object.keys(entries).length === 0) {
    delete all[comparisonId];
  } else {
    all[comparisonId] = entries;
  }
  writeAllNotes(all);
}

/** Removes all ratings and notes for a comparison (called when deleting a comparison). */
export function clearCompareNotes(comparisonId: string): void {
  if (!comparisonId) return;
  const all = readAllNotes();
  if (!(comparisonId in all)) return;
  delete all[comparisonId];
  writeAllNotes(all);
}
