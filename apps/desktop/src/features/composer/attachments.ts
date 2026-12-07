import type { WorkspaceId } from "@braid/protocol-ts";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { ulid } from "ulid";
import { api, isMockApi } from "../../lib/ipc";
import {
  type FileAttachment,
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

export function fileAttachment(path: string, cwd?: string): FileAttachment {
  const normalized = attachmentPath(path, cwd);
  return {
    id: ulid(),
    path: normalized,
    name: normalized.split("/").at(-1) || normalized,
  };
}

/** Uses the desktop dialog to select paths without granting file-content access. */
export async function pickFilePaths(): Promise<string[]> {
  if (!isMockApi && isTauri()) {
    const paths = await invoke<string | string[] | null>("plugin:dialog|open", {
      options: { directory: false, multiple: true, title: "添加文件附件" },
    });
    return typeof paths === "string" ? [paths] : (paths ?? []);
  }
  const path = window.prompt("输入文件路径")?.trim();
  return path ? [path] : [];
}

export function readImage(file: File): Promise<ImageAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const data = String(reader.result);
      resolve({
        id: ulid(),
        name: file.name || "剪贴板图片",
        mimeType: file.type,
        dataBase64: data.slice(data.indexOf(",") + 1),
      });
    };
    reader.onerror = () => reject(new Error(`无法读取图片 ${file.name}`));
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
  throw new Error(`无法唯一定位 ${file.name}，请用 @ 选择工作区文件`);
}
