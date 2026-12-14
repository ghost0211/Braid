import type {
  FileDiffSummary,
  Task,
  TaskEventEnvelope,
} from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AppShell } from "../../app/AppShell";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";
import {
  createTranscriptState,
  type TranscriptItem,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import {
  ArtifactsPanel,
  collectArtifacts,
  extractPathsFromMarkdown,
  filterArtifacts,
  normalizeArtifactPath,
  resolveRelativeArtifactPath,
  sortArtifacts,
} from "./index";

const SAMPLE_INLINE_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function renderWithUi(element: ReactElement) {
  return render(<TooltipProvider>{element}</TooltipProvider>);
}

async function hydrateStores() {
  await Promise.all([
    useProvidersStore.getState().load(),
    useWorkspacesStore.getState().load(),
    useTasksStore.getState().load(),
  ]);
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-artifacts-test",
    workspaceId: "ws-braid",
    title: "WP-43 产物面板验证",
    provider: "agy",
    model: "gemini-4-neon",
    mode: "default",
    effort: "high",
    approvalPolicy: "ask",
    status: "idle",
    unread: false,
    cwd: "D:\\proj\\Braid",
    worktree: null,
    providerSessionId: "agy-art-1",
    diffStats: { files: 2, additions: 40, deletions: 2 },
    pinned: false,
    archived: false,
    createdAt: 1_796_364_000_000,
    updatedAt: 1_796_364_100_000,
    lastEventSeq: 4,
    ...overrides,
  };
}

function seedTranscript(taskId: string, items: TranscriptItem[], lastSeq = 4) {
  const base = createTranscriptState(taskId);
  const index: Record<string, number> = {};
  items.forEach((item, idx) => {
    index[item.id] = idx;
  });
  useTranscriptStore.setState((store) => ({
    tasks: {
      ...store.tasks,
      [taskId]: {
        ...base,
        items,
        index,
        lastSeq,
        loading: false,
        ready: true,
        error: null,
      },
    },
  }));
}

beforeEach(async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  await hydrateStores();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useTranscriptStore.setState({ tasks: {} });
  useUiStore.setState({
    view: "main",
    selectedTaskId: null,
    rightPanelOpen: false,
    rightTab: "changes",
    rightPanelPayload: undefined,
  });
});

describe("WP-43 artifacts aggregation utilities", () => {
  test("aggregates and deduplicates diff, agent links, tool locations, file refs, and inline images", () => {
    const diffs: FileDiffSummary[] = [
      {
        path: "docs/handoff/WP-43.md",
        change: "added",
        additions: 52,
        deletions: 0,
        binary: false,
      },
      {
        path: "src/app.tsx",
        change: "modified",
        additions: 5,
        deletions: 1,
        binary: false,
      },
      {
        path: "docs/deleted.md",
        change: "deleted",
        additions: 0,
        deletions: 10,
        binary: false,
      },
      {
        path: "docs/renamed-new.md",
        change: { renamed: { from: "docs/renamed-old.md" } },
        additions: 2,
        deletions: 1,
        binary: false,
      },
      {
        path: "docs/handoff/assets/wp43-preview.png",
        change: "added",
        additions: 0,
        deletions: 0,
        binary: true,
      },
    ];

    const items: TranscriptItem[] = [
      {
        id: "user:t1",
        kind: "user",
        seq: 1,
        ts: 1000,
        turnId: "t1",
        content: [
          { text: { text: "请参考 README 并补充架构图" } },
          { fileRef: { path: "README.md", range: null } },
          { fileRef: { path: "src/index.ts", range: null } },
          {
            image: {
              mimeType: "image/png",
              dataBase64: SAMPLE_INLINE_PNG,
            },
          },
        ],
      },
      {
        id: "tool:1",
        kind: "tool",
        seq: 2,
        ts: 2000,
        turnId: "t1",
        itemId: "tool-1",
        toolKind: "edit",
        title: "Update docs",
        input: { path: "docs/guide.mdx" },
        locations: [{ path: "assets/diagram.svg", line: null }],
        status: "completed",
        output: {
          diff: {
            path: "docs/handoff/WP-43.md",
            unifiedDiff: "+hello",
          },
        },
      },
      {
        id: "agent:1",
        kind: "agent",
        seq: 3,
        ts: 3000,
        turnId: "t1",
        itemId: "msg-1",
        streaming: false,
        text: [
          "已更新 [WP-43 报告](file:///D:/proj/Braid/docs/handoff/WP-43.md#L1-L20) 与示意图 ![架构](docs/handoff/assets/wp43-architecture.svg)，并将 docs/renamed-old.md 重命名为 docs/renamed-new.md。",
          "另外请查阅 `文档/设计 规范/归档 记录.md` 和 assets/preview.png。",
          "忽略外链 https://example.com/remote.png、通配符 docs/handoff/assets/*.png、越界路径 ../secret.md 和工作区外路径 C:/Windows/win.png。",
        ].join("\n"),
      },
    ];

    const collected = collectArtifacts({
      diffs,
      items,
      taskCwd: "D:\\proj\\Braid",
    });

    const paths = collected.map((item) => item.path);
    expect(paths).toContain("docs/handoff/WP-43.md");
    expect(paths).toContain("docs/handoff/assets/wp43-preview.png");
    expect(paths).toContain("docs/handoff/assets/wp43-architecture.svg");
    expect(paths).toContain("文档/设计 规范/归档 记录.md");
    expect(paths).toContain("assets/preview.png");
    expect(paths).toContain("assets/diagram.svg");
    expect(paths).toContain("docs/guide.mdx");
    expect(paths).toContain("README.md");
    expect(paths).toContain("对话图片 #1.png");

    // Non-artifacts, deleted files, remote URLs, globs, and escapes are excluded.
    expect(paths).not.toContain("src/app.tsx");
    expect(paths).not.toContain("src/index.ts");
    expect(paths).not.toContain("docs/deleted.md");
    expect(paths).not.toContain("docs/renamed-old.md");
    expect(paths).toContain("docs/renamed-new.md");
    expect(paths.some((p) => p.includes("remote.png"))).toBe(false);
    expect(paths.some((p) => p.includes("*"))).toBe(false);
    expect(paths.some((p) => p.includes("secret.md"))).toBe(false);
    expect(paths.some((p) => p.includes("win.png"))).toBe(false);

    // Deduplicated WP-43.md merges diff + tool + message with diff taking primary source priority.
    const report = collected.find(
      (item) => item.path === "docs/handoff/WP-43.md",
    );
    expect(report).toBeDefined();
    expect(report?.source).toBe("diff");
    expect(report?.sources).toEqual(["diff", "tool", "message"]);
    expect(report?.change).toBe("added");
    expect(report?.lastSeq).toBe(3);

    // Inline image keeps base64 payload directly.
    const inlineImg = collected.find((item) => item.inlineImage);
    expect(inlineImg?.source).toBe("userImage");
    expect(inlineImg?.inlineImage?.dataBase64).toBe(SAMPLE_INLINE_PNG);

    // Filtering and sorting.
    const docs = filterArtifacts(collected, "markdown");
    const images = filterArtifacts(collected, "image");
    expect(docs.every((item) => item.kind === "markdown")).toBe(true);
    expect(images.every((item) => item.kind === "image")).toBe(true);
    expect(docs.length + images.length).toBe(collected.length);

    const byPath = sortArtifacts(collected, "path");
    expect(byPath[0]?.path).toBe("assets/diagram.svg");
  });

  test("normalizes Windows, CJK, and relative artifact paths safely", () => {
    expect(
      normalizeArtifactPath(
        "file:///D:/proj/Braid/docs/%E8%AE%BE%E8%AE%A1%20%E8%AF%B4%E6%98%8E.md#L12",
        "D:\\proj\\Braid",
      ),
    ).toBe("docs/设计 说明.md");
    expect(
      normalizeArtifactPath("../outside.png", "D:\\proj\\Braid"),
    ).toBeNull();
    expect(
      normalizeArtifactPath("https://example.com/a.md", "D:\\proj\\Braid"),
    ).toBeNull();
    expect(
      resolveRelativeArtifactPath(
        "docs/handoff/WP-43.md",
        "./assets/wp43-list.png",
        "D:\\proj\\Braid",
      ),
    ).toBe("docs/handoff/assets/wp43-list.png");
    expect(
      resolveRelativeArtifactPath(
        "docs/handoff/WP-43.md",
        "../../../escape.md",
        "D:\\proj\\Braid",
      ),
    ).toBeNull();
    expect(
      extractPathsFromMarkdown("详见 [说明](<文档/设计 规范/归档 记录.md>)"),
    ).toContain("文档/设计 规范/归档 记录.md");
  });
});

describe("WP-43 ArtifactsPanel UI & previews", () => {
  test("renders empty state when a task has no artifacts and recovers from diffTask errors", async () => {
    const task = makeTask({ id: "task-art-empty", lastEventSeq: 0 });
    useTasksStore.getState().upsert(task);
    seedTranscript(task.id, [], 0);
    act(() => {
      useUiStore.getState().selectTask(task.id);
    });

    const diffSpy = vi
      .spyOn(api, "diffTask")
      .mockRejectedValueOnce(new Error("git unavailable"))
      .mockResolvedValueOnce([]);

    renderWithUi(<ArtifactsPanel />);
    await screen.findByText("加载产物失败");
    expect(screen.getByText("git unavailable")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByText("本任务暂无文档或图片产物");
    expect(diffSpy).toHaveBeenCalledTimes(2);
  });

  test("renders a controlled file URL from an agent message", async () => {
    const id = "task-idle-unread";
    const path = "C:/Users/Test/.gemini/antigravity-cli/brain/abc/report.md";
    seedTranscript(id, [
      {
        id: "agent:1",
        kind: "agent",
        seq: 1,
        ts: 1000,
        turnId: "t1",
        itemId: "msg",
        streaming: false,
        text: "[Report](file:///" + path + ")",
      },
    ]);
    useUiStore.getState().selectTask(id);
    useUiStore.getState().openRightPanel("artifacts");
    vi.spyOn(api, "diffTask").mockResolvedValue([]);
    const read = vi
      .spyOn(api, "fileRead")
      .mockResolvedValue({
        text: "# Review",
        binary: false,
        size: 8,
        dataBase64: null,
        mimeType: null,
      });
    renderWithUi(<ArtifactsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: /report\.md/ }));
    await screen.findByRole("heading", { name: "Review" });
    expect(read).toHaveBeenCalledWith(id, path);
    for (const bad of [
      ".system_generated/a.md",
      "access-token.md",
      "%2e%2e/a.md",
      "key.png",
      "a.exe",
    ]) {
      expect(
        normalizeArtifactPath(
          "file:///home/test/.claude/plans/" + bad,
          "/repo",
        ),
      ).toBeNull();
    }
    expect(
      normalizeArtifactPath("/home/test/.claude/plans/a.png", "/repo"),
    ).toBe("/home/test/.claude/plans/a.png");
  });

  test("filters by type, previews Markdown with source toggle, and opens image zoom + lightbox", async () => {
    const taskId = "task-idle-unread";
    seedTranscript(taskId, [
      {
        id: "user:t1",
        kind: "user",
        seq: 1,
        ts: 1000,
        turnId: "t1",
        content: [
          { text: { text: "生成文档与图片产物" } },
          {
            image: {
              mimeType: "image/png",
              dataBase64: SAMPLE_INLINE_PNG,
            },
          },
        ],
      },
      {
        id: "agent:1",
        kind: "agent",
        seq: 2,
        ts: 2000,
        turnId: "t1",
        itemId: "msg-rich-1",
        streaming: false,
        text: "已完成 [说明文档](README.md)，示意图见 assets/preview.png，大图见 assets/oversized-4k.png。",
      },
    ]);

    act(() => {
      useUiStore.getState().selectTask(taskId);
      useUiStore.getState().openRightPanel("artifacts");
    });

    vi.spyOn(api, "diffTask").mockResolvedValue([
      {
        path: "README.md",
        change: "modified",
        additions: 12,
        deletions: 1,
        binary: false,
      },
    ]);

    renderWithUi(<ArtifactsPanel />);

    const list = await screen.findByRole("list", { name: "产物列表" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(4);

    // Filter to docs only.
    fireEvent.click(screen.getByRole("button", { name: /文档/ }));
    expect(
      within(screen.getByRole("list", { name: "产物列表" })).getAllByRole(
        "listitem",
      ),
    ).toHaveLength(1);

    // Open Markdown preview.
    fireEvent.click(screen.getByRole("button", { name: /README\.md/ }));
    await screen.findByRole("heading", { name: "Braid Mock Workspace" });

    // Switch to raw source view and back.
    fireEvent.click(screen.getByRole("button", { name: "源码" }));
    const sourceEl = await screen.findByTestId("artifact-markdown-source");
    expect(sourceEl.textContent).toContain("# Braid Mock Workspace");
    fireEvent.click(screen.getByRole("button", { name: "渲染" }));
    await screen.findByRole("heading", { name: "Braid Mock Workspace" });

    // Open in Files switches rightTab and sets payload path.
    fireEvent.click(screen.getByRole("button", { name: "在 Files 中打开" }));
    expect(useUiStore.getState().rightTab).toBe("files");
    expect(useUiStore.getState().rightPanelPayload).toEqual({
      path: "README.md",
    });
    act(() => {
      useUiStore.getState().openRightPanel("artifacts");
    });

    // Return to list and filter to images.
    fireEvent.click(screen.getByRole("button", { name: "返回产物列表" }));
    fireEvent.click(screen.getByRole("button", { name: /图片/ }));
    const imgList = await screen.findByRole("list", { name: "产物列表" });
    expect(within(imgList).getAllByRole("listitem")).toHaveLength(3);

    // Open mock PNG image preview via fileRead (dataBase64 + mimeType).
    fireEvent.click(screen.getByRole("button", { name: /preview\.png/ }));
    const previewImg = await screen.findByRole("img", { name: "preview.png" });
    expect(previewImg.getAttribute("src")).toMatch(
      /^data:image\/png;base64,iVBOR/,
    );
    expect(previewImg.getAttribute("data-zoom-mode")).toBe("fit");

    // Zoom controls: zoom in, 1:1, zoom out, fit.
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(screen.getByText("125%")).toBeTruthy();
    expect(previewImg.getAttribute("data-zoom-scale")).toBe("1.25");

    fireEvent.click(screen.getByRole("button", { name: "1:1" }));
    expect(screen.getByText("100%")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "缩小" }));
    expect(screen.getByText("75%")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "适应" }));
    expect(previewImg.getAttribute("data-zoom-mode")).toBe("fit");

    // Open fullscreen Lightbox dialog, zoom inside, then close.
    fireEvent.click(screen.getByRole("button", { name: "全屏灯箱" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("preview.png")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "灯箱放大" }));
    expect(within(dialog).getByText("125%")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭灯箱" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // Return to list and check oversized > 10 MiB image degradation.
    fireEvent.click(screen.getByRole("button", { name: "返回产物列表" }));
    fireEvent.click(screen.getByRole("button", { name: /oversized-4k\.png/ }));
    await screen.findByText(/图片超过 10 MB 内联预览上限（12\.00 MB）/);

    // Return to list and verify inline user image opens immediately without fileRead.
    const fileReadSpy = vi.spyOn(api, "fileRead");
    fireEvent.click(screen.getByRole("button", { name: "返回产物列表" }));
    fireEvent.click(screen.getByRole("button", { name: /对话图片 #1\.png/ }));
    const inlineImg = await screen.findByRole("img", {
      name: "对话图片 #1.png",
    });
    expect(inlineImg.getAttribute("src")).toBe(
      `data:image/png;base64,${SAMPLE_INLINE_PNG}`,
    );
    expect(fileReadSpy).not.toHaveBeenCalled();
  });

  test("handles fileRead error with retry and exposes Artifacts tab in AppShell", async () => {
    const task = makeTask({ id: "task-art-err" });
    useTasksStore.getState().upsert(task);
    seedTranscript(task.id, [
      {
        id: "agent:err",
        kind: "agent",
        seq: 1,
        ts: 1000,
        turnId: "t1",
        itemId: "msg-err",
        streaming: false,
        text: "请查看 README.md",
      },
    ]);

    act(() => {
      useUiStore.getState().selectTask(task.id);
      useUiStore.getState().openRightPanel("artifacts");
    });

    vi.spyOn(api, "diffTask").mockResolvedValue([]);
    vi.spyOn(api, "taskEvents").mockResolvedValue([] as TaskEventEnvelope[]);
    const readSpy = vi
      .spyOn(api, "fileRead")
      .mockRejectedValueOnce(new Error("permission denied"))
      .mockResolvedValueOnce({
        text: "# 恢复成功\n正文内容",
        binary: false,
        size: 24,
      });

    renderWithUi(<AppShell ipc="mock" />);

    const tab = await screen.findByRole("tab", { name: "Artifacts" });
    expect(tab.getAttribute("data-state")).toBe("active");

    fireEvent.click(await screen.findByRole("button", { name: /README\.md/ }));
    await screen.findByText(/无法读取产物：permission denied/);

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByRole("heading", { name: "恢复成功" });
    expect(readSpy).toHaveBeenCalledTimes(2);
  });

  test("mock fileRead returns dataBase64 and mimeType for sample images", async () => {
    const png = await api.fileRead("task-idle-unread", "assets/preview.png");
    expect(png.binary).toBe(true);
    expect(png.mimeType).toBe("image/png");
    expect(png.dataBase64).toMatch(/^iVBOR/);

    const svg = await api.fileRead("task-idle-unread", "assets/diagram.svg");
    expect(svg.binary).toBe(false);
    expect(svg.mimeType).toBe("image/svg+xml");
    expect(svg.text).toContain("<svg");
    expect(svg.dataBase64).toBeTruthy();
  });
});
