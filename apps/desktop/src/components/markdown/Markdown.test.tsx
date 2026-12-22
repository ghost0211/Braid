import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  resetPreviewMemory,
  setLinkOpenMode,
} from "../../features/preview/url";
import { api } from "../../lib/ipc";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { TooltipProvider } from "../ui";
import { CodeBlock, Markdown } from "./Markdown";
import { clearMarkdownImageCache } from "./markdown-images";

afterEach(() => {
  cleanup();
  clearMarkdownImageCache();
  resetPreviewMemory(true);
  localStorage.clear();
  useTranscriptStore.setState({ tasks: {} });
  useUiStore.setState({
    selectedTaskId: null,
    rightTab: "changes",
    rightPanelPayload: undefined,
  });
  vi.restoreAllMocks();
});

function renderWithProvider(children: ReactNode) {
  return render(<TooltipProvider>{children}</TooltipProvider>);
}

describe("Markdown", () => {
  test("renders GFM tables, task lists and a copyable fenced code block", () => {
    renderWithProvider(
      <Markdown>{`## Result

| Item | Status |
| --- | --- |
| Reducer | \`done\` |

- [x] pure reducer
- [ ] benchmark

\`\`\`typescript
const value = 1;
\`\`\`
`}</Markdown>,
    );

    expect(screen.getByRole("table")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Result" })).toBeTruthy();
    expect(screen.getByText("pure reducer")).toBeTruthy();
    expect(screen.getByText("typescript")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制代码" })).toBeTruthy();
  });

  test("collapses long code blocks and expands on demand", () => {
    const code = Array.from(
      { length: 30 },
      (_, index) => `const line${index + 1} = ${index + 1};`,
    ).join("\n");
    renderWithProvider(<CodeBlock code={code} language="typescript" />);

    const expand = screen.getByRole("button", {
      name: "展开全部 30 行",
    });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(expand);
    expect(screen.getByRole("button", { name: "收起代码" })).toBeTruthy();
  });

  test("opens inline file paths through the Files callback", () => {
    const opened: string[] = [];
    renderWithProvider(
      <Markdown onOpenFile={(path) => opened.push(path)}>
        {
          "Updated `src/auth/login.ts` and [tests/login.spec.ts](tests/login.spec.ts)."
        }
      </Markdown>,
    );

    fireEvent.click(screen.getByRole("button", { name: "src/auth/login.ts" }));
    fireEvent.click(
      screen.getByRole("button", { name: "tests/login.spec.ts" }),
    );
    expect(opened).toEqual(["src/auth/login.ts", "tests/login.spec.ts"]);
  });

  test("strips line anchors from relative and file URI links", () => {
    const opened: string[] = [];
    renderWithProvider(
      <Markdown onOpenFile={(path) => opened.push(path)}>
        {
          "See [math.js](file:///C:/work/repo/src/math.js#L5-L7) and [readme](README.md#L10)."
        }
      </Markdown>,
    );

    fireEvent.click(screen.getByRole("button", { name: "math.js" }));
    fireEvent.click(screen.getByRole("button", { name: "readme" }));
    expect(opened).toEqual(["C:/work/repo/src/math.js", "README.md"]);
  });

  test("decodes percent-encoded Chinese and space relative file links without matching non-file schemes", () => {
    const opened: string[] = [];
    renderWithProvider(
      <Markdown onOpenFile={(path) => opened.push(path)}>
        {
          "查看 [完整评审意见](./评审意见_04_智慧食堂开发库慢SQL治理方案.md)、[已编码链接](./%E8%AF%84%E5%AE%A1%20%E6%96%87%E6%A1%A3.md#L12) 与 [邮件](mailto:dev@example.com)。"
        }
      </Markdown>,
    );

    fireEvent.click(screen.getByRole("button", { name: "完整评审意见" }));
    fireEvent.click(screen.getByRole("button", { name: "已编码链接" }));
    expect(opened).toEqual([
      "./评审意见_04_智慧食堂开发库慢SQL治理方案.md",
      "./评审 文档.md",
    ]);
    expect(
      screen.getByRole("link", { name: "邮件" }).getAttribute("href"),
    ).toBe("mailto:dev@example.com");
  });

  test("opens Windows drive-letter Markdown links in Files instead of stripping them to empty external hrefs", () => {
    const opened: string[] = [];
    renderWithProvider(
      <Markdown onOpenFile={(path) => opened.push(path)}>
        {
          "[打开 AR01658218 借工专项核查 SQL](D:/proj/浦东数据稽核/deliverables/AR01658218_R060_借工只读核查.sql) 与 [第 12 行](C:/work/repo/src/app.ts:12) 以及 [无效协议](javascript:alert(1))"
        }
      </Markdown>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "打开 AR01658218 借工专项核查 SQL" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "第 12 行" }));
    expect(opened).toEqual([
      "D:/proj/浦东数据稽核/deliverables/AR01658218_R060_借工只读核查.sql",
      "C:/work/repo/src/app.ts",
    ]);
    // Sanitized empty hrefs must never render an <a href=""> that opens tauri.localhost.
    expect(screen.queryByRole("link", { name: "无效协议" })).toBeNull();
    expect(screen.getByText("无效协议")).toBeTruthy();
  });

  test("renders Codex file-citation directives as clickable file chips outside code blocks", () => {
    const opened: string[] = [];
    renderWithProvider(
      <Markdown onOpenFile={(path) => opened.push(path)}>
        {`已完成《新平台日志与流水表分区及归档策略方案》v0.1 评审稿。

**PDF 版，适合内部评审和传阅**

:codex-file-citation{path="D:/proj/新平台开发/output/pdf/新平台日志与流水表分区及归档策略方案_v0.1.pdf" purpose="output"}

**Markdown 版，方便后续修订和纳入开发规范**

::codex-file-citation{path="D:/proj/新平台开发/docs/设计评估/新平台日志与流水表分区及归档策略方案_v0.1.md" purpose="output"}

支持带空格、自定义标签与行号：:codex-file-citation[核心配置]{path="D:\\proj\\My Folder\\Dockerfile" start_line="10" end_line="20"}

行内代码保留原样：\`:codex-file-citation{path="D:/proj/ignored.md" purpose="output"}\`

\`\`\`markdown
:codex-file-citation{path="D:/proj/codeblock.md" purpose="output"}
\`\`\`
`}
      </Markdown>,
    );

    const pdfBtn = screen.getByRole("button", {
      name: "新平台日志与流水表分区及归档策略方案_v0.1.pdf",
    });
    const mdBtn = screen.getByRole("button", {
      name: "新平台日志与流水表分区及归档策略方案_v0.1.md",
    });
    const labeledBtn = screen.getByRole("button", {
      name: "核心配置:10-20",
    });

    fireEvent.click(pdfBtn);
    fireEvent.click(mdBtn);
    fireEvent.click(labeledBtn);
    expect(opened).toEqual([
      "D:/proj/新平台开发/output/pdf/新平台日志与流水表分区及归档策略方案_v0.1.pdf",
      "D:/proj/新平台开发/docs/设计评估/新平台日志与流水表分区及归档策略方案_v0.1.md",
      "D:/proj/My Folder/Dockerfile",
    ]);

    // Raw directive text inside inline code and fenced code blocks stays untouched.
    expect(
      screen.getByText(
        ':codex-file-citation{path="D:/proj/ignored.md" purpose="output"}',
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        ':codex-file-citation{path="D:/proj/codeblock.md" purpose="output"}',
      ),
    ).toBeTruthy();
  });

  test("routes http(s) links according to the linkOpenMode preference", () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    useUiStore.setState({
      selectedTaskId: "task-1",
      rightTab: "changes",
      rightPanelPayload: undefined,
    });

    renderWithProvider(
      <Markdown>
        {
          "Open [Local Dev](http://localhost:5173/app) or [Docs](https://example.com/docs)."
        }
      </Markdown>,
    );

    const localLink = screen.getByRole("link", { name: "Local Dev" });
    const docsLink = screen.getByRole("link", { name: "Docs" });

    // Default localPreview: local -> built-in Preview, external -> system browser
    fireEvent.click(localLink);
    expect(useUiStore.getState()).toMatchObject({
      rightTab: "preview",
      rightPanelPayload: { url: "http://localhost:5173/app" },
    });
    expect(openSpy).not.toHaveBeenCalled();

    fireEvent.click(docsLink);
    expect(openSpy).toHaveBeenCalledWith(
      "https://example.com/docs",
      "_blank",
      "noopener,noreferrer",
    );

    // alwaysPreview: external -> built-in Preview
    openSpy.mockClear();
    setLinkOpenMode("alwaysPreview");
    fireEvent.click(docsLink);
    expect(useUiStore.getState()).toMatchObject({
      rightTab: "preview",
      rightPanelPayload: { url: "https://example.com/docs" },
    });
    expect(openSpy).not.toHaveBeenCalled();

    // system: local -> system browser
    useUiStore.setState({ rightTab: "changes", rightPanelPayload: undefined });
    setLinkOpenMode("system");
    fireEvent.click(localLink);
    expect(useUiStore.getState().rightTab).toBe("changes");
    expect(openSpy).toHaveBeenCalledWith(
      "http://localhost:5173/app",
      "_blank",
      "noopener,noreferrer",
    );
  });

  test("renders inline workspace, file URI, Windows path, and bare-filename images via controlled fileRead with cache and lightbox", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2d8AAAAASUVORK5CYII=";
    const opened: string[] = [];
    const readSpy = vi
      .spyOn(api, "fileRead")
      .mockImplementation(async (_taskId, path) => {
        if (
          path === "preview_detail_full_20261222.png" ||
          path === "docs/shots/ui.png" ||
          path === "assets/真实 截图.png"
        ) {
          return {
            binary: true,
            size: 68,
            dataBase64: pngBase64,
            mimeType: "image/png",
          };
        }
        throw { code: "not_found", message: `File '${path}' not found` };
      });
    const searchSpy = vi
      .spyOn(api, "workspaceSearchFiles")
      .mockResolvedValue(["docs/shots/ui.png"]);

    const { unmount } = renderWithProvider(
      <Markdown
        imageContext={{
          taskId: "task-img-1",
          cwd: "D:/proj/demo",
          workspaceId: "ws-demo",
        }}
        onOpenFile={(path) => opened.push(path)}
      >
        {`![日计划稽核完整明细页效果](file:///D:/proj/demo/preview_detail_full_20261222.png)

![中文截图](D:/proj/demo/assets/%E7%9C%9F%E5%AE%9E%20%E6%88%AA%E5%9B%BE.png)

![子目录裸文件名](ui.png)`}
      </Markdown>,
    );

    const img1 = await screen.findByRole<HTMLImageElement>("img", {
      name: "日计划稽核完整明细页效果",
    });
    expect(img1.getAttribute("src")).toBe(`data:image/png;base64,${pngBase64}`);

    const img2 = await screen.findByRole<HTMLImageElement>("img", {
      name: "中文截图",
    });
    expect(img2.getAttribute("src")).toBe(`data:image/png;base64,${pngBase64}`);

    const img3 = await screen.findByRole<HTMLImageElement>("img", {
      name: "子目录裸文件名",
    });
    expect(img3.getAttribute("src")).toBe(`data:image/png;base64,${pngBase64}`);
    expect(searchSpy).toHaveBeenCalledWith("ws-demo", "ui.png", 20);

    // Clicking an inline image opens the full-size lightbox and can jump to the right panel.
    fireEvent.click(
      screen.getByRole("button", {
        name: "放大查看图片 日计划稽核完整明细页效果",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "在右侧打开" }));
    expect(opened).toEqual(["preview_detail_full_20261222.png"]);

    // Remounting (as in virtualized scroll) serves immediately from LRU cache without re-reading IPC.
    const callsAfterFirstRender = readSpy.mock.calls.length;
    unmount();
    renderWithProvider(
      <Markdown
        imageContext={{
          taskId: "task-img-1",
          cwd: "D:/proj/demo",
          workspaceId: "ws-demo",
        }}
      >
        {
          "![日计划稽核完整明细页效果](file:///D:/proj/demo/preview_detail_full_20261222.png)"
        }
      </Markdown>,
    );
    expect(
      screen
        .getByRole("img", { name: "日计划稽核完整明细页效果" })
        .getAttribute("src"),
    ).toBe(`data:image/png;base64,${pngBase64}`);
    expect(readSpy.mock.calls.length).toBe(callsAfterFirstRender);
  });

  test("resolves relative images against basePath, allows safe data:image URIs, blocks unsafe schemes, and shows retryable fallback on error", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2d8AAAAASUVORK5CYII=";
    let attempts = 0;
    vi.spyOn(api, "fileRead").mockImplementation(async (_taskId, path) => {
      if (path === "docs/assets/arch.png") {
        attempts += 1;
        if (attempts === 1) {
          throw { code: "not_found", message: "missing initially" };
        }
        return {
          binary: true,
          size: 68,
          dataBase64: pngBase64,
          mimeType: "image/png",
        };
      }
      return {
        binary: true,
        size: 12 * 1024 * 1024,
      };
    });

    renderWithProvider(
      <Markdown
        imageContext={{
          taskId: "task-img-2",
          cwd: "/repo",
          basePath: "docs/guide.md",
        }}
      >
        {`![架构图](./assets/arch.png)

![内联图](data:image/png;base64,${pngBase64})

![超大图](huge.png)

![恶意脚本](javascript:alert(1))`}
      </Markdown>,
    );

    // Safe data:image URI renders immediately.
    expect(
      screen.getByRole("img", { name: "内联图" }).getAttribute("src"),
    ).toBe(`data:image/png;base64,${pngBase64}`);

    // Unsafe javascript: scheme never renders an <img>.
    expect(screen.queryByRole("img", { name: "恶意脚本" })).toBeNull();
    expect(screen.getByText("恶意脚本")).toBeTruthy();

    // Oversized image renders clean limit fallback.
    expect(
      await screen.findByText("图片超过内联预览上限（12.0 MB）"),
    ).toBeTruthy();

    // Missing image shows fallback with retry button; clicking retry reloads and renders image.
    const archFallback = (await screen.findByText("架构图")).closest(
      ".md-image-fallback",
    ) as HTMLElement;
    expect(archFallback).toBeTruthy();
    const retryBtn = within(archFallback).getByRole("button", {
      name: "重新加载图片",
    });
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(
        screen.getByRole("img", { name: "架构图" }).getAttribute("src"),
      ).toBe(`data:image/png;base64,${pngBase64}`);
    });
  });
});
