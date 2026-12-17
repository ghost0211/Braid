import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  resetPreviewMemory,
  setLinkOpenMode,
} from "../../features/preview/url";
import { useUiStore } from "../../stores/ui";
import { TooltipProvider } from "../ui";
import { CodeBlock, Markdown } from "./Markdown";

afterEach(() => {
  cleanup();
  resetPreviewMemory(true);
  localStorage.clear();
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
});
