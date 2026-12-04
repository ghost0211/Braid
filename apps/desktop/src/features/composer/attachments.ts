import type { WorkspaceId } from "@braid/protocol-ts";
import { ulid } from "ulid";
import { api } from "../../lib/ipc";
import type { ImageAttachment } from "./prompt";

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
