import type { WorkspaceId } from "@braid/protocol-ts";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ulid } from "ulid";
import { t } from "../../i18n";
import { api, isMockApi } from "../../lib/ipc";
import {
  type FileAttachment,
  type FileAttachmentSource,
  type ImageAttachment,
  relativePath,
} from "./prompt";

/** Builds a path reference without opening the file. */
export function attachmentPath(path: string, cwd?: string): string {
  const normalized = path.replaceAll("\\", "/");
  const root = cwd?.replaceAll("\\", "/").replace(/\/+$/, "");
  const windows = Boolean(root && /^(?:[a-z]:|\/\/)/i.test(root));
  const comparable = windows ? normalized.toLowerCase() : normalized;
  const prefix =
    root === undefined ? undefined : `${windows ? root.toLowerCase() : root}/`;
  const relative =
    prefix && comparable.startsWith(prefix)
      ? relativePath(normalized.slice(prefix.length))
      : undefined;
  return relative ?? normalized;
}

export function fileAttachment(
  path: string,
  cwd?: string,
  source?: FileAttachmentSource,
): FileAttachment {
  const normalized = attachmentPath(path, cwd);
  return {
    id: ulid(),
    path: normalized,
    name: normalized.split("/").at(-1) || normalized,
    ...(source ? { source } : {}),
  };
}

/** Listens for desktop drops inside the current targets in CSS pixels. */
export function listenForNativeDrop(
  targets: () => (Element | null | undefined)[],
  onDrop: (paths: string[]) => void,
): () => void {
  if (isMockApi || !isTauri()) return () => {};
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void getCurrentWebview()
    .onDragDropEvent(({ payload }) => {
      if (disposed || payload.type !== "drop") return;
      const scale = window.devicePixelRatio || 1;
      const x = payload.position.x / scale;
      const y = payload.position.y / scale;
      if (
        targets().some((element) => {
          if (!element?.isConnected) return false;
          const rect = element.getBoundingClientRect();
          return (
            x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
          );
        })
      )
        onDrop(payload.paths);
    })
    .then((cleanup) => {
      if (disposed) cleanup();
      else unlisten = cleanup;
    })
    .catch((error: unknown) =>
      console.warn(t("composer.attachments.nativeDropWarn"), error),
    );
  return () => {
    disposed = true;
    unlisten?.();
  };
}

/** Reads raster images and leaves all other attachments as path references. */
export async function readNativeAttachment(
  path: string,
  imageSupport: boolean,
  cwd?: string,
): Promise<
  | { file: FileAttachment; image?: never }
  | { image: ImageAttachment; file?: never }
> {
  if (!/\.(png|jpe?g|webp|gif|bmp)$/i.test(path))
    return { file: fileAttachment(path, cwd, "local") };
  if (!imageSupport)
    throw new Error(t("composer.editor.imagesUnsupportedShort"));
  return { image: { id: ulid(), ...(await api.attachmentReadImage(path)) } };
}

/** Uses the desktop dialog to select paths without granting file-content access. */
export async function pickFilePaths(): Promise<string[]> {
  if (!isMockApi && isTauri()) {
    const paths = await invoke<string | string[] | null>("plugin:dialog|open", {
      options: {
        directory: false,
        multiple: true,
        title: t("composer.editor.addFile"),
      },
    });
    return typeof paths === "string" ? [paths] : (paths ?? []);
  }
  const path = window.prompt(t("composer.attachments.promptPath"))?.trim();
  return path ? [path] : [];
}

export function readImage(file: File): Promise<ImageAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const data = String(reader.result);
      resolve({
        id: ulid(),
        name: file.name || t("composer.attachments.clipboardImage"),
        mimeType: file.type,
        dataBase64: data.slice(data.indexOf(",") + 1),
      });
    };
    reader.onerror = () =>
      reject(
        new Error(
          t("composer.attachments.readImageFailed", { name: file.name }),
        ),
      );
    reader.readAsDataURL(file);
  });
}

export async function droppedFilePath(workspaceId: WorkspaceId, file: File) {
  const relative = file.webkitRelativePath?.replaceAll("\\", "/");
  const paths = await api.workspaceSearchFiles(
    workspaceId,
    relative || file.name,
    100,
  );
  const exact = paths.filter((path) => {
    const normalized = path.replaceAll("\\", "/");
    return relative
      ? relative === normalized
      : normalized.split("/").at(-1) === file.name;
  });
  if (exact.length === 1 && paths.length < 100) return exact[0];
  throw new Error(t("composer.attachments.ambiguousDrop", { name: file.name }));
}
