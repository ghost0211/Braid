import { afterEach, expect, test } from "vitest";
import { useDraftsStore } from "../../stores/drafts";

afterEach(() => {
  useDraftsStore.setState({ drafts: {} });
  useDraftsStore.persist.clearStorage();
});

test("isolates drafts by task and hydrates text, file refs and images after refresh", async () => {
  const { update } = useDraftsStore.getState();
  update("task-a", (draft) => ({
    ...draft,
    text: '检查 @"文档/设计 规范.md"',
  }));
  update("task-b", (draft) => ({
    ...draft,
    text: "另一项任务",
    images: [
      { id: "1", name: "截图.png", mimeType: "image/png", dataBase64: "aW1n" },
    ],
  }));
  const saved = useDraftsStore.getState().drafts;
  const storage = localStorage.getItem(
    useDraftsStore.persist.getOptions().name ?? "",
  );
  useDraftsStore.setState({ drafts: {} });
  localStorage.setItem("braid-composer-drafts", storage ?? "");
  await useDraftsStore.persist.rehydrate();
  expect(useDraftsStore.getState().drafts).toEqual(saved);
});

test("only clears the submitted snapshot when newer typing exists", () => {
  const { update, clear } = useDraftsStore.getState();
  update("task-a", (draft) => ({ ...draft, text: "已提交" }));
  const submitted = useDraftsStore.getState().drafts["task-a"];
  update("task-a", (draft) => ({ ...draft, text: "新增文字" }));
  clear("task-a", submitted);
  expect(useDraftsStore.getState().drafts["task-a"]?.text).toBe("新增文字");
});

test("ignores no-op updates and clears content-equivalent draft copies", () => {
  const { update, clear } = useDraftsStore.getState();
  update("task-a", (draft) => ({
    ...draft,
    text: "你好世界",
    files: [{ id: "f1", path: "src/app.ts", name: "app.ts" }],
  }));
  const first = useDraftsStore.getState().drafts["task-a"];
  expect(first).toBeDefined();

  // Identical text/attachments update must keep the exact same object reference.
  update("task-a", (draft) => ({ ...draft, text: "你好世界" }));
  expect(useDraftsStore.getState().drafts["task-a"]).toBe(first);

  // Even when clear receives a structurally equal copy (different reference), it still clears.
  const clonedCopy = {
    text: "你好世界",
    images: [],
    files: [{ id: "f1", path: "src/app.ts", name: "app.ts" }],
  };
  clear("task-a", clonedCopy);
  expect(useDraftsStore.getState().drafts["task-a"]).toBeUndefined();
});
