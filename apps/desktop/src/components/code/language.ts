import {
  LanguageDescription,
  type LanguageSupport,
} from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import type { Extension } from "@codemirror/state";

const cache = new Map<string, Promise<LanguageSupport>>();

function fileBasename(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

/** Finds a CodeMirror language description for a file path (Windows/POSIX safe). */
export function matchLanguageForPath(
  path: string | undefined,
): LanguageDescription | null {
  if (!path) return null;
  const name = fileBasename(path.trim());
  if (!name) return null;
  return LanguageDescription.matchFilename(languages, name);
}

/** Lazily loads and caches a CodeMirror language extension matching `path`. */
export async function loadLanguageForPath(
  path: string | undefined,
): Promise<Extension | null> {
  const desc = matchLanguageForPath(path);
  if (!desc) return null;
  let pending = cache.get(desc.name);
  if (!pending) {
    pending = desc.load();
    cache.set(desc.name, pending);
  }
  try {
    const support = await pending;
    return support.extension;
  } catch {
    cache.delete(desc.name);
    return null;
  }
}
