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
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import { useQueueStore } from "../../stores/queue";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import {
  createTranscriptState,
  type TranscriptItem,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { ConversationView } from "../conversation/ConversationView";
import {
  ArtifactsPanel,
  classifyArtifactPath,
  collectArtifacts,
  DOCX_PREVIEW_MIME,
  extractPathsFromMarkdown,
  filterArtifacts,
  formatJsonPreview,
  normalizeArtifactPath,
  parseDelimitedTable,
  prefersArtifactsPreview,
  resetPlanArtifactState,
  resolveRelativeArtifactPath,
  sortArtifacts,
  XLSX_PREVIEW_MIME,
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
  resetPlanArtifactState(true);
  useDraftsStore.setState({ drafts: {} });
  useQueueStore.setState({ queues: {}, direct: {} });
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useTranscriptStore.setState({ tasks: {} });
  useUiStore.setState({
    view: "main",
    selectedTaskId: null,
    pendingScrollTarget: null,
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
        text: `[Report](file:///${path})`,
      },
    ]);
    useUiStore.getState().selectTask(id);
    useUiStore.getState().openRightPanel("artifacts");
    vi.spyOn(api, "diffTask").mockResolvedValue([]);
    const read = vi.spyOn(api, "fileRead").mockResolvedValue({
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
          `file:///home/test/.claude/plans/${bad}`,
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

    const tab = await screen.findByRole("tab", { name: "产物" });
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

describe("WP-111 plan review, diff, walkthrough screenshots, and conversation banner", () => {
  const BRAIN_DIR = "/home/tester/.gemini/antigravity-cli/brain/conv-wp111";
  const PLAN_PATH = `${BRAIN_DIR}/implementation_plan.md`;
  const TASKS_PATH = `${BRAIN_DIR}/task.md`;
  const WALKTHROUGH_PATH = `${BRAIN_DIR}/walkthrough.md`;
  const SHOT_PATH = `${BRAIN_DIR}/verify-ui.png`;

  const PLAN_V1 = [
    "# 实施计划",
    "",
    "## 架构设计",
    "使用定时轮询刷新状态。",
    "",
    "## 验证步骤",
    "运行核心单测。",
  ].join("\n");

  const PLAN_V2 = [
    "# 实施计划",
    "",
    "## 架构设计",
    "改用事件订阅同步状态。",
    "新增多版本 Diff 视图。",
    "",
    "## 验证步骤",
    "运行核心单测。",
  ].join("\n");

  const TASK_MD = [
    "# 任务清单",
    "- [x] 识别三类核心产物",
    "- [x] 解析复选框进度",
    "- [x] 支持计划行级 Diff",
    "- [ ] 完善批注回传",
    "- [ ] 补充交接文档",
  ].join("\n");

  const WALKTHROUGH_MD = [
    "# 验收演练",
    "已完成界面验收，截图见 ![验收截图](verify-ui.png)。",
  ].join("\n");

  test("pins plan/tasks/walkthrough with checklist progress, shows v1->v2 diff, and jumps to turn", async () => {
    const task = makeTask({
      id: "task-wp111-diff",
      cwd: "/repo/Braid",
      lastEventSeq: 6,
    });
    useTasksStore.getState().upsert(task);
    seedTranscript(
      task.id,
      [
        {
          id: "agent:plan-1",
          kind: "agent",
          seq: 2,
          ts: Date.now() - 60_000,
          turnId: "t1",
          itemId: "msg-plan",
          streaming: false,
          text: `已生成 [实施计划](file://${PLAN_PATH}) 与 [任务清单](file://${TASKS_PATH})。`,
        },
        {
          id: "agent:walk-1",
          kind: "agent",
          seq: 4,
          ts: Date.now() - 30_000,
          turnId: "t2",
          itemId: "msg-walk",
          streaming: false,
          text: `验收报告 [walkthrough.md](file://${WALKTHROUGH_PATH})，截图 [verify-ui.png](file://${SHOT_PATH})，另附 README.md。`,
        },
      ],
      6,
    );

    act(() => {
      useUiStore.getState().selectTask(task.id);
      useUiStore.getState().openRightPanel("artifacts");
    });

    vi.spyOn(api, "diffTask").mockResolvedValue([]);
    let planContent = PLAN_V1;
    vi.spyOn(api, "fileRead").mockImplementation(async (_tid, filePath) => {
      if (filePath === PLAN_PATH) {
        return {
          text: planContent,
          binary: false,
          size: planContent.length,
          dataBase64: null,
          mimeType: null,
        };
      }
      if (filePath === TASKS_PATH) {
        return {
          text: TASK_MD,
          binary: false,
          size: TASK_MD.length,
          dataBase64: null,
          mimeType: null,
        };
      }
      if (filePath === WALKTHROUGH_PATH) {
        return {
          text: WALKTHROUGH_MD,
          binary: false,
          size: WALKTHROUGH_MD.length,
          dataBase64: null,
          mimeType: null,
        };
      }
      if (filePath === SHOT_PATH) {
        return {
          text: undefined,
          binary: true,
          size: 120,
          dataBase64: SAMPLE_INLINE_PNG,
          mimeType: "image/png",
        };
      }
      return {
        text: "# Readme",
        binary: false,
        size: 8,
        dataBase64: null,
        mimeType: null,
      };
    });

    renderWithUi(<ArtifactsPanel />);

    // Pinned section shows plan, tasks with 3/5 checklist progress, and walkthrough.
    const pinnedSection = await screen.findByRole("region", {
      name: "计划与演练置顶产物",
    });
    expect(within(pinnedSection).getByText("实施计划")).toBeTruthy();
    expect(within(pinnedSection).getByText("任务清单")).toBeTruthy();
    expect(within(pinnedSection).getByText("验收演练")).toBeTruthy();
    await within(pinnedSection).findByText("已完成 3 / 5");
    expect(
      within(pinnedSection).getByRole("progressbar", {
        name: "任务清单完成进度：3 / 5",
      }),
    ).toBeTruthy();

    // Clicking jump-to-turn sets pendingScrollTarget to that artifact's lastSeq.
    fireEvent.click(
      within(pinnedSection).getByRole("button", {
        name: "定位到 implementation_plan.md 所在会话轮次",
      }),
    );
    expect(useUiStore.getState().pendingScrollTarget).toMatchObject({
      taskId: task.id,
      seq: 2,
    });

    // Agent updates implementation_plan.md -> refresh captures v2 snapshot.
    planContent = PLAN_V2;
    fireEvent.click(screen.getByRole("button", { name: "刷新产物列表" }));
    await within(pinnedSection).findByText("v2");

    // Open plan detail view and toggle "查看变更" to inspect line-level diff.
    fireEvent.click(
      within(pinnedSection).getByRole("button", {
        name: /实施计划.*implementation_plan\.md/,
      }),
    );
    const diffBtn = await screen.findByRole("button", { name: "查看变更" });
    fireEvent.click(diffBtn);

    const diffView = await screen.findByTestId("plan-diff-view");
    expect(within(diffView).getByText("v1 → v2")).toBeTruthy();
    expect(within(diffView).getByText("+2")).toBeTruthy();
    expect(within(diffView).getByText("-1")).toBeTruthy();
    expect(within(diffView).getByText("使用定时轮询刷新状态。")).toBeTruthy();
    expect(within(diffView).getByText("改用事件订阅同步状态。")).toBeTruthy();

    // Return to list, open walkthrough, and verify related screenshot strip opens image preview.
    fireEvent.click(screen.getByRole("button", { name: "返回产物列表" }));
    fireEvent.click(
      await screen.findByRole("button", {
        name: /验收演练.*walkthrough\.md/,
      }),
    );
    const strip = await screen.findByRole("region", {
      name: "验收演练关联截图",
    });
    expect(within(strip).getByText("关联截图 (1)")).toBeTruthy();

    fireEvent.click(
      within(strip).getByRole("button", { name: "查看截图 verify-ui.png" }),
    );
    const shotImg = await screen.findByRole("img", { name: "verify-ui.png" });
    expect(shotImg.getAttribute("src")).toMatch(
      /^data:image\/png;base64,iVBOR/,
    );
  });

  test("supports plan annotations with revision submission (preserves on failure, clears on success) and safe approve/draft fallback", async () => {
    const task = makeTask({
      id: "task-wp111-review",
      cwd: "/repo/Braid",
      status: "idle",
      lastEventSeq: 3,
    });
    useTasksStore.getState().upsert(task);
    seedTranscript(
      task.id,
      [
        {
          id: "agent:plan-review",
          kind: "agent",
          seq: 3,
          ts: Date.now(),
          turnId: "t1",
          itemId: "msg-plan-review",
          streaming: false,
          text: `计划已写入 [implementation_plan.md](file://${PLAN_PATH})`,
        },
      ],
      3,
    );

    act(() => {
      useUiStore.getState().selectTask(task.id);
      useUiStore.getState().openRightPanel("artifacts", { path: PLAN_PATH });
    });

    vi.spyOn(api, "diffTask").mockResolvedValue([]);
    vi.spyOn(api, "fileRead").mockResolvedValue({
      text: PLAN_V1,
      binary: false,
      size: PLAN_V1.length,
      dataBase64: null,
      mimeType: null,
    });

    const promptSpy = vi
      .spyOn(api, "taskPrompt")
      .mockRejectedValueOnce(new Error("agent disconnected"))
      .mockResolvedValueOnce("turn-rev-1")
      .mockResolvedValueOnce("turn-app-1");

    renderWithUi(
      <>
        <ArtifactsPanel />
        <ToastViewport />
      </>,
    );

    await screen.findByRole("region", { name: "实施计划审阅操作栏" });

    // Add two annotations, delete one, keeping one active note.
    fireEvent.click(screen.getByRole("button", { name: "添加批注" }));
    fireEvent.change(screen.getByLabelText("批注内容"), {
      target: { value: "请改用事件驱动而非定时轮询" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存批注" }));

    fireEvent.click(screen.getByRole("button", { name: "添加批注" }));
    fireEvent.change(screen.getByLabelText("批注内容"), {
      target: { value: "临时批注稍后删除" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存批注" }));

    expect(screen.getByText("请改用事件驱动而非定时轮询")).toBeTruthy();
    expect(screen.getByText("临时批注稍后删除")).toBeTruthy();

    const deleteBtns = screen.getAllByRole("button", { name: "删除批注" });
    fireEvent.click(deleteBtns[1]);
    expect(screen.queryByText("临时批注稍后删除")).toBeNull();

    // First revision submission fails -> error toast shown and annotation MUST remain intact.
    fireEvent.click(screen.getByRole("button", { name: "按批注修改计划 (1)" }));
    await waitFor(() => {
      expect(promptSpy).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText("请改用事件驱动而非定时轮询")).toBeTruthy();

    // Second revision submission succeeds -> structured prompt sent and annotations cleared.
    fireEvent.click(screen.getByRole("button", { name: "按批注修改计划 (1)" }));
    await waitFor(() => {
      expect(promptSpy).toHaveBeenCalledTimes(2);
    });
    const sentBlocks = promptSpy.mock.calls[1]?.[1];
    const sentText =
      sentBlocks && "text" in sentBlocks[0] ? sentBlocks[0].text.text : "";
    expect(sentText).toContain("implementation_plan.md");
    expect(sentText).toContain("请改用事件驱动而非定时轮询");

    await waitFor(() => {
      expect(screen.queryByText("请改用事件驱动而非定时轮询")).toBeNull();
    });

    // Advance lastEventSeq as the backend would after a turn, then test idle "批准实施".
    act(() => {
      useTasksStore.getState().upsert({ ...task, lastEventSeq: 4 });
    });
    fireEvent.click(screen.getByRole("button", { name: "批准实施" }));
    await waitFor(() => {
      expect(promptSpy).toHaveBeenCalledTimes(3);
    });
    const approveBlocks = promptSpy.mock.calls[2]?.[1];
    const approveText =
      approveBlocks && "text" in approveBlocks[0]
        ? approveBlocks[0].text.text
        : "";
    expect(approveText).toContain("批准");
    expect(approveText).toContain("implementation_plan.md");

    // When task is running, clicking "批准实施" MUST NOT call taskPrompt; writes to draft safely.
    act(() => {
      useTasksStore
        .getState()
        .upsert({ ...task, status: "running", lastEventSeq: 5 });
    });
    fireEvent.click(screen.getByRole("button", { name: "批准实施" }));
    expect(promptSpy).toHaveBeenCalledTimes(3);
    expect(useDraftsStore.getState().drafts[task.id]?.text).toContain(
      "implementation_plan.md",
    );

    // Running task with annotations: editing note and clicking revision writes to draft & preserves note.
    fireEvent.click(screen.getByRole("button", { name: "添加批注" }));
    fireEvent.change(screen.getByLabelText("批注内容"), {
      target: { value: "运行中补充批注" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存批注" }));

    fireEvent.click(screen.getByRole("button", { name: "编辑批注" }));
    fireEvent.change(screen.getByLabelText("批注内容"), {
      target: { value: "运行中修改后的批注" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存批注" }));
    expect(screen.getByText("运行中修改后的批注")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "按批注修改计划 (1)" }));
    expect(promptSpy).toHaveBeenCalledTimes(3);
    expect(useDraftsStore.getState().drafts[task.id]?.text).toContain(
      "运行中修改后的批注",
    );
    expect(screen.getByText("运行中修改后的批注")).toBeTruthy();
  });

  test("renders compact PlanArtifactBanner in ConversationView and opens plan review on click", async () => {
    const task = makeTask({
      id: "task-wp111-banner",
      cwd: "/repo/Braid",
      lastEventSeq: 4,
    });
    useTasksStore.getState().upsert(task);
    seedTranscript(
      task.id,
      [
        {
          id: "user:b1",
          kind: "user",
          seq: 1,
          ts: 1000,
          turnId: "t1",
          content: [{ text: { text: "请先起草实施计划" } }],
        },
        {
          id: "agent:b2",
          kind: "agent",
          seq: 2,
          ts: 2000,
          turnId: "t1",
          itemId: "msg-b2",
          streaming: false,
          text: `计划已生成：[implementation_plan.md](file://${PLAN_PATH})，任务进度见 [task.md](file://${TASKS_PATH})。`,
        },
      ],
      4,
    );

    act(() => {
      useUiStore.getState().selectTask(task.id);
      useUiStore.setState({ rightPanelOpen: false, rightTab: "changes" });
    });

    vi.spyOn(api, "fileRead").mockImplementation(async (_tid, filePath) => {
      if (filePath === PLAN_PATH) {
        return {
          text: PLAN_V1,
          binary: false,
          size: PLAN_V1.length,
          dataBase64: null,
          mimeType: null,
        };
      }
      return {
        text: TASK_MD,
        binary: false,
        size: TASK_MD.length,
        dataBase64: null,
        mimeType: null,
      };
    });

    renderWithUi(<ConversationView taskId={task.id} />);

    const banner = await screen.findByRole("region", {
      name: "实施计划快捷入口",
    });
    expect(within(banner).getByText("实施计划")).toBeTruthy();
    expect(within(banner).getByText("v1")).toBeTruthy();
    await within(banner).findByText("任务进度 3/5");

    fireEvent.click(within(banner).getByRole("button", { name: "打开审阅" }));
    expect(useUiStore.getState().rightPanelOpen).toBe(true);
    expect(useUiStore.getState().rightTab).toBe("artifacts");
    expect(useUiStore.getState().rightPanelPayload).toEqual({
      path: PLAN_PATH,
    });

    // Once right panel is open on Artifacts tab, banner hides automatically.
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "实施计划快捷入口" }),
      ).toBeNull();
    });
  });

  test("exposes localized English labels and accessible button names across plan review and banner", async () => {
    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });

    const task = makeTask({
      id: "task-wp111-en-a11y",
      cwd: "/repo/Braid",
      lastEventSeq: 3,
    });
    useTasksStore.getState().upsert(task);
    seedTranscript(
      task.id,
      [
        {
          id: "agent:en-1",
          kind: "agent",
          seq: 2,
          ts: Date.now(),
          turnId: "t1",
          itemId: "msg-en-1",
          streaming: false,
          text: `Plan: [implementation_plan.md](file://${PLAN_PATH}) and [task.md](file://${TASKS_PATH}).`,
        },
      ],
      3,
    );

    act(() => {
      useUiStore.getState().selectTask(task.id);
      useUiStore.setState({ rightPanelOpen: false, rightTab: "changes" });
    });

    vi.spyOn(api, "diffTask").mockResolvedValue([]);
    vi.spyOn(api, "fileRead").mockImplementation(async (_tid, filePath) => ({
      text: filePath === PLAN_PATH ? PLAN_V1 : TASK_MD,
      binary: false,
      size: 64,
      dataBase64: null,
      mimeType: null,
    }));

    const { container } = renderWithUi(
      <>
        <ConversationView taskId={task.id} />
        <ArtifactsPanel />
      </>,
    );

    await screen.findByRole("region", {
      name: "Implementation plan quick banner",
    });
    await screen.findByRole("region", {
      name: "Pinned plan and walkthrough artifacts",
    });
    await screen.findByText("3 / 5 completed");

    const buttons = container.querySelectorAll<HTMLButtonElement>("button");
    for (const btn of buttons) {
      const hasName = Boolean(
        (btn.textContent ?? "").trim() ||
          btn.getAttribute("aria-label")?.trim() ||
          btn.getAttribute("aria-labelledby")?.trim(),
      );
      expect(hasName, `Button missing accessible name: ${btn.outerHTML}`).toBe(
        true,
      );
    }

    await act(async () => {
      await useSettingsStore.getState().setLocale("zh-CN");
    });
  });
});

describe("WP-125 artifact extraction caching & 120-turn consistency", () => {
  test("extractPathsFromMarkdown cache returns defensive copies and stays consistent", () => {
    const markdown =
      "Updated [spec](docs/spec.md), `assets/hero.png`, and docs/notes.md";
    const first = extractPathsFromMarkdown(markdown);
    expect(first).toEqual(["docs/spec.md", "assets/hero.png", "docs/notes.md"]);

    // Mutating the caller's array must never corrupt subsequent cached reads.
    first.push("corrupted.md");
    first[0] = "mutated.md";

    const second = extractPathsFromMarkdown(markdown);
    expect(second).toEqual([
      "docs/spec.md",
      "assets/hero.png",
      "docs/notes.md",
    ]);
  });

  test("collectArtifacts stays consistent across 120 finalized turns and streaming tail updates", () => {
    const items: TranscriptItem[] = [];
    let seq = 0;
    for (let i = 1; i <= 120; i += 1) {
      seq += 1;
      items.push({
        id: `user:t-${i}`,
        kind: "user",
        seq,
        ts: 1_000_000 + seq * 100,
        turnId: `t-${i}`,
        content: [{ text: { text: `Check turn ${i}` } }],
      });
      seq += 1;
      items.push({
        id: `tool:t-${i}:read`,
        kind: "tool",
        seq,
        ts: 1_000_000 + seq * 100,
        turnId: `t-${i}`,
        itemId: `read-${i}`,
        toolKind: "read",
        title: `Read docs/turn-${i}.md`,
        input: { path: `docs/turn-${i}.md` },
        locations: [],
        status: "completed",
        output: null,
        children: [],
      });
      seq += 1;
      items.push({
        id: `agent:t-${i}:msg`,
        kind: "agent",
        seq,
        ts: 1_000_000 + seq * 100,
        turnId: `t-${i}`,
        itemId: `msg-${i}`,
        streaming: false,
        text: `Summary for turn ${i}: see [report](docs/report-${i}.md) and \`images/chart-${i}.png\`.`,
      });
    }

    const baseArtifacts = collectArtifacts({
      diffs: [],
      items,
      taskCwd: "/repo/Braid",
    });
    expect(baseArtifacts).toHaveLength(360);

    // Simulate incremental streaming deltas on turn 121 while all 120 prior items keep references.
    let currentItems = [
      ...items,
      {
        id: "agent:t-121:msg",
        kind: "agent" as const,
        seq: seq + 1,
        ts: 2_000_000,
        turnId: "t-121",
        itemId: "msg-121",
        streaming: true,
        text: "Drafting final findings...",
      },
    ];
    let latest = collectArtifacts({
      diffs: [],
      items: currentItems,
      taskCwd: "/repo/Braid",
    });
    expect(latest).toHaveLength(360);

    // New path appears mid-stream -> cache misses for the new streaming item and picks it up.
    currentItems = [
      ...items,
      {
        id: "agent:t-121:msg",
        kind: "agent" as const,
        seq: seq + 2,
        ts: 2_000_100,
        turnId: "t-121",
        itemId: "msg-121",
        streaming: true,
        text: "Drafting final findings in [final.md](docs/final-121.md)!",
      },
    ];
    latest = collectArtifacts({
      diffs: [],
      items: currentItems,
      taskCwd: "/repo/Braid",
    });
    expect(latest).toHaveLength(361);
    expect(latest[0]?.path).toBe("docs/final-121.md");
  });
});

describe("Multi-format Artifact Previews (HTML, CSV/TSV/XLSX, PDF, DOCX, JSON/SQL)", () => {
  test("classifies extended formats, excludes noisy lockfiles, and parses CSV/JSON accurately", () => {
    expect(classifyArtifactPath("reports/chart.html")).toBe("html");
    expect(classifyArtifactPath("exports/audit.csv")).toBe("table");
    expect(classifyArtifactPath("exports/sheet.xlsx")).toBe("table");
    expect(classifyArtifactPath("docs/spec.pdf")).toBe("document");
    expect(classifyArtifactPath("docs/review.docx")).toBe("document");
    expect(classifyArtifactPath("queries/check.sql")).toBe("data");
    expect(classifyArtifactPath("data/result.json")).toBe("data");
    expect(prefersArtifactsPreview("reports/chart.html")).toBe(true);
    expect(prefersArtifactsPreview("exports/sheet.xlsx")).toBe(true);
    expect(prefersArtifactsPreview("docs/spec.pdf")).toBe(true);
    expect(prefersArtifactsPreview("queries/check.sql")).toBe(false);

    const collected = collectArtifacts({
      diffs: [
        {
          path: "package-lock.json",
          change: "modified",
          additions: 500,
          deletions: 100,
          binary: false,
        },
        {
          path: "exports/audit.csv",
          change: "added",
          additions: 10,
          deletions: 0,
          binary: false,
        },
      ],
      items: [],
      taskCwd: "/repo/Braid",
    });
    expect(collected.map((item) => item.path)).toEqual(["exports/audit.csv"]);

    const csv = parseDelimitedTable(
      '\uFEFFname,amount,note\n"Alice, Jr.",120,"line ""ok"""\nBob,40,plain\n',
      ",",
    );
    expect(csv.totalRows).toBe(3);
    expect(csv.totalCols).toBe(3);
    expect(csv.rows[1]).toEqual(["Alice, Jr.", "120", 'line "ok"']);

    expect(formatJsonPreview('{"a":1,"b":[2]}')).toEqual({
      text: '{\n  "a": 1,\n  "b": [\n    2\n  ]\n}',
      valid: true,
    });
    expect(formatJsonPreview("{bad")).toEqual({ text: "{bad", valid: false });
  });

  test("renders interactive CSV/XLSX tables, sandboxed HTML, PDF Blob iframe, DOCX Markdown, and formatted JSON", async () => {
    const taskId = "task-idle-unread";
    const createObjectURLSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:braid-test/pdf-1");
    const revokeObjectURLSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);

    const filePayloads: Record<
      string,
      {
        text?: string;
        binary: boolean;
        size: number;
        dataBase64: string | null;
        mimeType: string | null;
      }
    > = {
      "exports/audit.csv": {
        text: "Item,Score\nBeta,10\nAlpha,30\n",
        binary: false,
        size: 32,
        dataBase64: null,
        mimeType: null,
      },
      "exports/workbook.xlsx": {
        text: JSON.stringify({
          sheets: [
            {
              name: "Summary",
              rows: [
                ["Metric", "Value"],
                ["Pass", "98"],
              ],
              totalRows: 2,
              totalCols: 2,
              truncated: false,
            },
            {
              name: "Details",
              rows: [
                ["Code", "Note"],
                ["AR01", "Checked"],
              ],
              totalRows: 2,
              totalCols: 2,
              truncated: false,
            },
          ],
          truncatedSheets: false,
        }),
        binary: false,
        size: 1024,
        dataBase64: null,
        mimeType: XLSX_PREVIEW_MIME,
      },
      "reports/dashboard.html": {
        text: "<html><body><h1>Sales Chart</h1></body></html>",
        binary: false,
        size: 46,
        dataBase64: null,
        mimeType: null,
      },
      "docs/manual.pdf": {
        binary: true,
        size: 120,
        dataBase64: btoa("%PDF-1.4\n%%EOF"),
        mimeType: "application/pdf",
      },
      "docs/review.docx": {
        text: "# Review Findings\n\n- Verified SQL join\n",
        binary: false,
        size: 800,
        dataBase64: null,
        mimeType: DOCX_PREVIEW_MIME,
      },
      "data/config.json": {
        text: '{"env":"prod","count":3}',
        binary: false,
        size: 24,
        dataBase64: null,
        mimeType: null,
      },
    };

    vi.spyOn(api, "diffTask").mockResolvedValue(
      Object.keys(filePayloads).map((path) => ({
        path,
        change: "added" as const,
        additions: 1,
        deletions: 0,
        binary:
          path.endsWith(".pdf") ||
          path.endsWith(".xlsx") ||
          path.endsWith(".docx"),
      })),
    );
    vi.spyOn(api, "fileRead").mockImplementation(async (_tid, path) => {
      const payload = filePayloads[path];
      if (!payload) throw new Error(`unexpected path: ${path}`);
      return payload;
    });

    act(() => {
      useUiStore.getState().selectTask(taskId);
      useUiStore.getState().openRightPanel("artifacts");
    });

    renderWithUi(<ArtifactsPanel />);

    // Filter chips appear for tables, HTML, PDF/Word, and data.
    expect(await screen.findByRole("button", { name: /表格/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /网页/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /PDF\/Word/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /数据/ })).toBeTruthy();

    // 1. CSV interactive table: filter and sort
    fireEvent.click(screen.getByRole("button", { name: /audit\.csv/ }));
    const csvViewer = await screen.findByTestId("artifact-table-viewer");
    expect(within(csvViewer).getByText("Alpha")).toBeTruthy();
    expect(within(csvViewer).getByText("Beta")).toBeTruthy();
    fireEvent.change(within(csvViewer).getByLabelText("筛选表格行"), {
      target: { value: "Alpha" },
    });
    expect(within(csvViewer).queryByText("Beta")).toBeNull();
    expect(within(csvViewer).getByText("Alpha")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "返回产物列表" }));

    // 2. XLSX multi-sheet switching
    fireEvent.click(screen.getByRole("button", { name: /workbook\.xlsx/ }));
    const xlsxViewer = await screen.findByTestId("artifact-table-viewer");
    expect(within(xlsxViewer).getByText("98")).toBeTruthy();
    fireEvent.click(within(xlsxViewer).getByRole("tab", { name: "Details" }));
    expect(within(xlsxViewer).getByText("AR01")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "返回产物列表" }));

    // 3. HTML sandboxed iframe (allow-scripts ONLY, no allow-same-origin)
    fireEvent.click(screen.getByRole("button", { name: /dashboard\.html/ }));
    const htmlViewer = await screen.findByTestId("artifact-html-viewer");
    const htmlFrame = htmlViewer.querySelector("iframe") as HTMLIFrameElement;
    expect(htmlFrame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(htmlFrame.getAttribute("srcdoc")).toContain("Sales Chart");
    fireEvent.click(screen.getByRole("button", { name: "返回产物列表" }));

    // 4. PDF Blob URL iframe + revoke on back
    fireEvent.click(screen.getByRole("button", { name: /manual\.pdf/ }));
    const pdfViewer = await screen.findByTestId("artifact-pdf-viewer");
    const pdfFrame = pdfViewer.querySelector("iframe") as HTMLIFrameElement;
    expect(pdfFrame.getAttribute("src")).toBe("blob:braid-test/pdf-1");
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "返回产物列表" }));
    expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:braid-test/pdf-1");

    // 5. DOCX Markdown rendering
    fireEvent.click(screen.getByRole("button", { name: /review\.docx/ }));
    const docxViewer = await screen.findByTestId("artifact-docx-viewer");
    expect(
      within(docxViewer).getByRole("heading", { name: "Review Findings" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "返回产物列表" }));

    // 6. JSON formatted preview (CodeMirror mounts its editor view asynchronously in jsdom)
    fireEvent.click(screen.getByRole("button", { name: /config\.json/ }));
    const dataViewer = await screen.findByTestId("artifact-data-viewer");
    await waitFor(() => {
      expect(dataViewer.textContent).toContain('"env"');
    });
  });
});
