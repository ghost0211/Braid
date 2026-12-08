import { expect, test, vi } from "vitest";
import { api } from "../../lib/ipc";
import { fileAttachment, readNativeAttachment } from "./attachments";
import { buildPrompt, emptyDraft, hasPrompt } from "./prompt";

test("preserves literal text and serializes explicit files and images", () => {
  const text = "参考 @xterm/xterm 和 @braid/protocol-ts（说明）。";
  const path = "文档/浦东数据稽核功能调整设计1207（精简版） .docx";
  const images = [
    { id: "1", name: "截图.png", mimeType: "image/png", dataBase64: "aW1n" },
  ];
  expect(buildPrompt({ text, images, files: [fileAttachment(path)] })).toEqual([
    { text: { text } },
    { fileRef: { path, range: null } },
    { image: { mimeType: "image/png", dataBase64: "aW1n" } },
  ]);
});

test("keeps email, absolute paths, traversal, and an unfinished mention as text", () => {
  const text = String.raw`a@example.test @D:\secret.txt @/etc/hosts @../SECRET @`;
  expect(buildPrompt({ ...emptyDraft, text })).toEqual([{ text: { text } }]);
  expect(buildPrompt({ ...emptyDraft, text: "  \n " })).toEqual([]);
});

test("encodes picked files as unique path references", () => {
  const cwd = String.raw`D:\工作区\Braid 项目`;
  const inside = fileAttachment(
    String.raw`d:\工作区\braid 项目\数据\说明 文件.txt`,
    cwd,
  );
  const outside = fileAttachment(
    String.raw`D:\工作区\Braid 项目2\快照.zip`,
    cwd,
  );
  const unc = fileAttachment(String.raw`\\server\共享\日志.txt`);
  const draft = { ...emptyDraft, files: [inside, outside, outside, unc] };
  expect(inside.path).toBe("数据/说明 文件.txt");
  expect(hasPrompt(draft)).toBe(true);
  expect(buildPrompt(draft)).toEqual([
    { fileRef: { path: "数据/说明 文件.txt", range: null } },
    { fileRef: { path: "D:/工作区/Braid 项目2/快照.zip", range: null } },
    { fileRef: { path: "//server/共享/日志.txt", range: null } },
  ]);
});

test("native drops only read eligible images and preserve a Windows short path reference", async () => {
  const read = vi.spyOn(api, "attachmentReadImage").mockResolvedValue({
    name: "截图.png",
    mimeType: "image/png",
    dataBase64: "iVBORw0KGgo=",
  });
  try {
    const outside = String.raw`D:\DOWNLO~1\中文 文件\appconfig-102.zip`;
    const attachment = await readNativeAttachment(outside, false, "D:/项目");
    expect(attachment.file?.path).toBe(
      "D:/DOWNLO~1/中文 文件/appconfig-102.zip",
    );
    expect(read).not.toHaveBeenCalled();
    const image = String.raw`D:\下载\截图.png`;
    await expect(readNativeAttachment(image, false)).rejects.toThrow(
      "不支持图片",
    );
    expect(read).not.toHaveBeenCalled();
    expect((await readNativeAttachment(image, true)).image?.name).toBe(
      "截图.png",
    );
    expect(read).toHaveBeenCalledExactlyOnceWith(image);
  } finally {
    read.mockRestore();
  }
});
