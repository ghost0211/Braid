import type { ContentBlock } from "@braid/protocol-ts";

export interface ImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
}

export interface FileAttachment {
  id: string;
  path: string;
  name: string;
}

export interface PromptDraft {
  text: string;
  images: readonly ImageAttachment[];
  files?: readonly FileAttachment[];
}

export const emptyDraft: PromptDraft = { text: "", images: [] };

export function hasPrompt(draft: PromptDraft): boolean {
  return Boolean(
    draft.text.trim() || draft.images.length || draft.files?.length,
  );
}

/** Returns a safe workspace-relative reference with normalized separators. */
export function relativePath(value: string): string | undefined {
  const path = value.replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    !path ||
    path.startsWith("/") ||
    /^[a-z]:/i.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    return undefined;
  return path;
}

/** Formats a workspace path as editable prompt text, quoting paths with spaces. */
export function fileMention(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  return /[\s"@()[\]{}<>，。！？、；：）》,!?;:]/.test(normalized) ||
    normalized.endsWith(".")
    ? `@${JSON.stringify(normalized)}`
    : `@${normalized}`;
}

/** Finds references and their editable spans without consuming surrounding text. */
export function findFileMentions(text: string) {
  const pattern =
    /(^|[\s([{（【])@(?:"((?:[^"\\\r\n]|\\["\\])+)"|((?:[A-Za-z]:)?[^\s"@()[\]{}<>，。！？、；：）》,!?;:]+))/g;
  return Array.from(text.matchAll(pattern)).flatMap((match) => {
    const token = match[3]?.replace(/\.+$/, "");
    const path = relativePath(
      match[2]?.replace(/\\(["\\])/g, "$1") ?? token ?? "",
    );
    if (!path) return [];
    const start = match.index + match[1].length;
    const length = match[2] ? match[2].length + 3 : (token?.length ?? 0) + 1;
    return [{ path, start, end: start + length }];
  });
}

/** Serializes inline references, followed by any additional path and image attachments. */
export function buildPrompt(draft: PromptDraft): ContentBlock[] {
  const content: ContentBlock[] = [];
  const referenced = new Set<string>();
  let offset = 0;
  for (const { path, start, end } of findFileMentions(draft.text)) {
    const text = draft.text.slice(offset, start);
    if (text.trim()) content.push({ text: { text } });
    content.push({ fileRef: { path, range: null } });
    referenced.add(path);
    offset = end;
  }
  const text = draft.text.slice(offset);
  if (text.trim()) content.push({ text: { text } });
  for (const { path } of draft.files ?? []) {
    if (referenced.has(path)) continue;
    referenced.add(path);
    content.push({ fileRef: { path, range: null } });
  }
  for (const { mimeType, dataBase64 } of draft.images)
    content.push({ image: { mimeType, dataBase64 } });
  return content;
}

export function promptError(error: unknown): string {
  return error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
    ? error.message
    : "请稍后重试";
}
