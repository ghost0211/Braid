import { expect, test } from "vitest";
import { fileAttachment } from "./attachments";
import { buildPrompt, emptyDraft, fileMention, hasPrompt } from "./prompt";

test("parses text, file references, and images in IPC format", () => {
  const text = String.raw`参考 @src\auth\login.ts 以及 ${fileMention("文档/设计 规范/说明 文档.txt")}。`;
  const images = [
    { id: "1", name: "截图.png", mimeType: "image/png", dataBase64: "aW1n" },
  ];
  expect(buildPrompt({ text, images })).toEqual([
    { text: { text: "参考 " } },
    { fileRef: { path: "src/auth/login.ts", range: null } },
    { text: { text: " 以及 " } },
    { fileRef: { path: "文档/设计 规范/说明 文档.txt", range: null } },
    { text: { text: "。" } },
    { image: { mimeType: "image/png", dataBase64: "aW1n" } },
  ]);
});

test("keeps email, absolute paths, traversal, and an unfinished mention as text", () => {
  const text = String.raw`a@example.test @D:\secret.txt @/etc/hosts @../SECRET @`;
  expect(buildPrompt({ ...emptyDraft, text })).toEqual([{ text: { text } }]);
  expect(buildPrompt({ ...emptyDraft, text: "  \n " })).toEqual([]);
});

test("encodes picked files as unique path references alongside inline mentions", () => {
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
  expect(buildPrompt({ ...draft, text: fileMention(inside.path) })).toEqual([
    { fileRef: { path: "数据/说明 文件.txt", range: null } },
    { fileRef: { path: "D:/工作区/Braid 项目2/快照.zip", range: null } },
    { fileRef: { path: "//server/共享/日志.txt", range: null } },
  ]);
});
