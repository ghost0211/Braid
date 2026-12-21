import type { ContentBlock } from "@braid/protocol-ts";
import { t } from "../../i18n";

export interface ImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
}

export type FileAttachmentSource = "local" | "workspace";

export interface FileAttachment {
  id: string;
  path: string;
  name: string;
  source?: FileAttachmentSource;
  localPath?: string;
  uploadedRemotePath?: string;
  uploadedHostId?: string;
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

/** Serializes text followed by the explicitly attached paths and images. */
export function buildPrompt(draft: PromptDraft): ContentBlock[] {
  const content: ContentBlock[] = [];
  const referenced = new Set<string>();
  const { text } = draft;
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
    : t("common.tryAgainLater");
}
