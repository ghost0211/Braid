import { expect, test } from "vitest";
import { buildPrompt, emptyDraft, fileMention } from "./prompt";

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
