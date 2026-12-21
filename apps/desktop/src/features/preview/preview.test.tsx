import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { createSeedState } from "../../lib/ipc/mock/seed";
import { useDraftsStore } from "../../stores/drafts";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import {
  createTranscriptState,
  type TranscriptItem,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import {
  computeViewportFrameMetrics,
  extractLocalPreviewUrls,
  extractLocalUrlsFromText,
  formatPreviewChipLabel,
  getLinkOpenMode,
  getRememberedPreviewUrl,
  LINK_OPEN_MODE_STORAGE_KEY,
  normalizePreviewUrl,
  openExternalPreviewUrl,
  openWebLink,
  PREVIEW_IFRAME_SANDBOX,
  PREVIEW_INSPECTOR_PROTOCOL,
  PreviewPanel,
  REDACTED_VALUE,
  rememberPreviewUrl,
  resetPreviewMemory,
  setLinkOpenMode,
  shouldOpenInPreview,
} from "./index";

const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

vi.mock("@tauri-apps/api/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tauri-apps/api/core")>();
  return {
    ...actual,
    isTauri: vi.fn(() => false),
    invoke: vi.fn(),
  };
});

function seedTaskTranscript(taskId: string, items: TranscriptItem[]) {
  const base = createTranscriptState(taskId);
  useTranscriptStore.setState((state) => ({
    tasks: {
      ...state.tasks,
      [taskId]: {
        ...base,
        items,
        ready: true,
        loading: false,
        lastSeq: items.at(-1)?.seq ?? 0,
      },
    },
  }));
}

function makeRect(width: number, height: number): DOMRect {
  return {
    width,
    height,
    top: 0,
    left: 0,
    right: width,
    bottom: height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  };
}

describe("normalizePreviewUrl security whitelist & normalization", () => {
  test("accepts http/https local and public URLs and auto-completes bare hosts", () => {
    expect(normalizePreviewUrl("localhost:3000")).toMatchObject({
      ok: true,
      url: "http://localhost:3000/",
      isLocal: true,
    });
    expect(
      normalizePreviewUrl("localhost:5173/dashboard?tab=1#top"),
    ).toMatchObject({
      ok: true,
      url: "http://localhost:5173/dashboard?tab=1#top",
      isLocal: true,
    });
    expect(normalizePreviewUrl("127.0.0.1:8080/api")).toMatchObject({
      ok: true,
      url: "http://127.0.0.1:8080/api",
      isLocal: true,
    });
    expect(normalizePreviewUrl("[::1]:3000")).toMatchObject({
      ok: true,
      url: "http://[::1]:3000/",
      isLocal: true,
    });
    expect(normalizePreviewUrl(":4173/app")).toMatchObject({
      ok: true,
      url: "http://localhost:4173/app",
      isLocal: true,
    });
    expect(normalizePreviewUrl("http://localhost:3000")).toMatchObject({
      ok: true,
      url: "http://localhost:3000/",
      isLocal: true,
    });
    expect(normalizePreviewUrl("https://example.com/docs")).toMatchObject({
      ok: true,
      url: "https://example.com/docs",
      isLocal: false,
    });
    expect(normalizePreviewUrl("example.com")).toMatchObject({
      ok: true,
      url: "https://example.com/",
      isLocal: false,
    });
    expect(normalizePreviewUrl("example.com:8443/app")).toMatchObject({
      ok: true,
      url: "https://example.com:8443/app",
      isLocal: false,
    });
  });

  test("strictly rejects dangerous and non-HTTP(S) protocols", () => {
    const blockedCases = [
      ["javascript:alert(1)", "javascript:"],
      ["  JaVaScRiPt:void(0)", "javascript:"],
      ["java\tscript:alert(1)", "javascript:"],
      ["javascript:3000", "javascript:"],
      ["file:///C:/Windows/win.ini", "file:"],
      ["file:/etc/passwd", "file:"],
      ["data:text/html,<script>alert(1)</script>", "data:"],
      ["blob:http://localhost:3000/1234", "blob:"],
      ["vbscript:msgbox(1)", "vbscript:"],
      ["tauri://localhost/index.html", "tauri:"],
      ["asset://localhost/image.png", "asset:"],
      ["ftp://files.example.com", "ftp:"],
      ["about:blank", "about:"],
      ["chrome://settings", "chrome:"],
    ] as const;

    for (const [input, expectedProtocol] of blockedCases) {
      const result = normalizePreviewUrl(input);
      expect(result, `input=${input}`).toEqual({
        ok: false,
        error: "blockedProtocol",
        protocol: expectedProtocol,
      });
    }
  });

  test("rejects empty and malformed inputs", () => {
    expect(normalizePreviewUrl("")).toEqual({ ok: false, error: "empty" });
    expect(normalizePreviewUrl("   ")).toEqual({ ok: false, error: "empty" });
    expect(normalizePreviewUrl("//evil.com/path")).toEqual({
      ok: false,
      error: "invalidUrl",
    });
    expect(normalizePreviewUrl("not a url")).toEqual({
      ok: false,
      error: "invalidUrl",
    });
    expect(normalizePreviewUrl("localhost:99999")).toEqual({
      ok: false,
      error: "invalidUrl",
    });
    expect(normalizePreviewUrl("http://")).toEqual({
      ok: false,
      error: "invalidUrl",
    });
  });
});

describe("extractLocalPreviewUrls transcript scanner", () => {
  test("extracts, cleans ANSI sequences, normalizes 0.0.0.0, filters non-service URLs, and deduplicates", () => {
    const viteStdout = [
      "  VITE v6.1.0  ready in 320 ms",
      "  ➜  Local:   \u001b[36mhttp://localhost:\u001b[1m5173\u001b[22m/\u001b[39m",
      "  ➜  Network: http://0.0.0.0:5173/",
      "  ➜  Loopback: http://127.0.0.1:5173/app",
      "  HMR client: http://localhost:5173/@vite/client",
      "  Source file: http://localhost:5173/src/App.tsx",
      "  Asset: http://localhost:5173/favicon.ico",
      "  Postgres: http://localhost:5432/",
      "  Redis: http://127.0.0.1:6379/",
      "  WebSocket: ws://localhost:5173/ws",
    ].join("\n");

    expect(extractLocalUrlsFromText(viteStdout)).toEqual([
      "http://localhost:5173/",
      "http://127.0.0.1:5173/app",
    ]);

    expect(
      extractLocalUrlsFromText(
        "服务已启动：http://localhost:3000/login，请查收。",
      ),
    ).toEqual(["http://localhost:3000/login"]);
  });

  test("scans tool terminal/text outputs and agent messages newest-turn first with deduplication", () => {
    const items: TranscriptItem[] = [
      {
        id: "tool:1",
        seq: 1,
        ts: 1000,
        turnId: "turn-1",
        kind: "tool",
        itemId: "1",
        toolKind: "execute",
        title: "pnpm dev",
        input: null,
        locations: [],
        status: "completed",
        output: {
          terminal: {
            output:
              "Listening on http://localhost:3000 and http://127.0.0.1:3000/",
            exitCode: 0,
          },
        },
      },
      {
        id: "tool:2",
        seq: 2,
        ts: 2000,
        turnId: "turn-1",
        kind: "tool",
        itemId: "2",
        toolKind: "edit",
        title: "diff",
        input: null,
        locations: [],
        status: "completed",
        output: {
          diff: {
            path: "vite.config.ts",
            unifiedDiff: "+ const url = 'http://localhost:9999/';",
          },
        },
      },
      {
        id: "agent:1",
        seq: 3,
        ts: 3000,
        turnId: "turn-2",
        kind: "agent",
        itemId: "a1",
        text: "前端服务已切到 http://localhost:5173/ ，旧端口仍为 http://localhost:3000/ 。",
        streaming: false,
      },
    ];

    // Turn 2 agent message appears first; diff output (9999) is ignored; 3000 is deduplicated.
    expect(extractLocalPreviewUrls(items)).toEqual([
      "http://localhost:5173/",
      "http://localhost:3000/",
      "http://127.0.0.1:3000/",
    ]);
    expect(formatPreviewChipLabel("http://localhost:5173/")).toBe(
      "localhost:5173",
    );
    expect(formatPreviewChipLabel("http://127.0.0.1:3000/app")).toBe(
      "127.0.0.1:3000/app",
    );
  });
});

describe("computeViewportFrameMetrics", () => {
  test("computes auto and scaled fixed viewport metrics accurately", () => {
    expect(computeViewportFrameMetrics("auto", 380, 600)).toMatchObject({
      preset: "auto",
      logicalWidth: null,
      scale: 1,
    });

    const desktopNarrow = computeViewportFrameMetrics("desktop", 380, 600);
    expect(desktopNarrow.logicalWidth).toBe(1280);
    expect(desktopNarrow.scale).toBeCloseTo((380 - 24) / 1280, 3);
    expect(desktopNarrow.displayWidth).toBe(356);

    const mobileWide = computeViewportFrameMetrics("mobile", 600, 700);
    expect(mobileWide.logicalWidth).toBe(390);
    expect(mobileWide.scale).toBe(1);
    expect(mobileWide.displayWidth).toBe(390);
  });
});

describe("openExternalPreviewUrl", () => {
  afterEach(() => {
    vi.mocked(isTauri).mockReset().mockReturnValue(false);
    vi.mocked(invoke).mockReset();
    vi.restoreAllMocks();
  });

  test("opens safe URLs via window.open in mock mode and opener plugin in Tauri mode, rejecting unsafe schemes", async () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    expect(await openExternalPreviewUrl("javascript:alert(1)")).toBe(false);
    expect(openSpy).not.toHaveBeenCalled();

    expect(await openExternalPreviewUrl("localhost:5173")).toBe(true);
    expect(openSpy).toHaveBeenCalledWith(
      "http://localhost:5173/",
      "_blank",
      "noopener,noreferrer",
    );

    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    expect(await openExternalPreviewUrl("https://example.com/app")).toBe(true);
    expect(invoke).toHaveBeenCalledWith("plugin:opener|open_url", {
      url: "https://example.com/app",
    });
  });
});

describe("linkOpenMode preference & openWebLink routing", () => {
  beforeEach(() => {
    localStorage.clear();
    resetPreviewMemory(true);
  });

  afterEach(() => {
    resetPreviewMemory(true);
    localStorage.clear();
    vi.restoreAllMocks();
  });

  test("defaults to localPreview, persists changes, and evaluates shouldOpenInPreview per mode", () => {
    expect(getLinkOpenMode()).toBe("localPreview");

    expect(
      shouldOpenInPreview("http://localhost:5173/app", "localPreview"),
    ).toBe(true);
    expect(shouldOpenInPreview("http://127.0.0.1:8080/", "localPreview")).toBe(
      true,
    );
    expect(
      shouldOpenInPreview("https://example.com/docs", "localPreview"),
    ).toBe(false);

    expect(shouldOpenInPreview("http://localhost:5173/", "alwaysPreview")).toBe(
      true,
    );
    expect(
      shouldOpenInPreview("https://example.com/docs", "alwaysPreview"),
    ).toBe(true);

    expect(shouldOpenInPreview("http://localhost:5173/", "system")).toBe(false);
    expect(shouldOpenInPreview("https://example.com/docs", "system")).toBe(
      false,
    );
    expect(shouldOpenInPreview("javascript:alert(1)", "alwaysPreview")).toBe(
      false,
    );

    setLinkOpenMode("alwaysPreview");
    expect(getLinkOpenMode()).toBe("alwaysPreview");
    expect(localStorage.getItem(LINK_OPEN_MODE_STORAGE_KEY)).toBe(
      "alwaysPreview",
    );

    resetPreviewMemory(false);
    expect(getLinkOpenMode()).toBe("alwaysPreview");
  });

  test("openWebLink routes to built-in Preview or system browser based on mode and callback availability", async () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const previewSpy = vi.fn();

    // Default localPreview: local -> preview, external -> system
    expect(
      await openWebLink("http://localhost:5173/demo", {
        openInPreview: previewSpy,
      }),
    ).toBe(true);
    expect(previewSpy).toHaveBeenCalledWith("http://localhost:5173/demo");
    expect(openSpy).not.toHaveBeenCalled();

    expect(
      await openWebLink("https://example.com/guide", {
        openInPreview: previewSpy,
      }),
    ).toBe(true);
    expect(openSpy).toHaveBeenCalledWith(
      "https://example.com/guide",
      "_blank",
      "noopener,noreferrer",
    );

    // alwaysPreview: external -> preview when callback is present, else falls back to system
    previewSpy.mockClear();
    openSpy.mockClear();
    setLinkOpenMode("alwaysPreview");
    expect(
      await openWebLink("https://example.com/guide", {
        openInPreview: previewSpy,
      }),
    ).toBe(true);
    expect(previewSpy).toHaveBeenCalledWith("https://example.com/guide");
    expect(openSpy).not.toHaveBeenCalled();

    expect(await openWebLink("https://example.com/guide")).toBe(true);
    expect(openSpy).toHaveBeenCalledWith(
      "https://example.com/guide",
      "_blank",
      "noopener,noreferrer",
    );

    // system: local -> system
    previewSpy.mockClear();
    openSpy.mockClear();
    setLinkOpenMode("system");
    expect(
      await openWebLink("http://localhost:5173", { openInPreview: previewSpy }),
    ).toBe(true);
    expect(previewSpy).not.toHaveBeenCalled();
    expect(openSpy).toHaveBeenCalledWith(
      "http://localhost:5173/",
      "_blank",
      "noopener,noreferrer",
    );

    // Unsafe scheme is rejected in all modes
    expect(
      await openWebLink("javascript:alert(1)", {
        openInPreview: previewSpy,
        mode: "alwaysPreview",
      }),
    ).toBe(false);
  });
});

describe("PreviewPanel interactive behavior", () => {
  let stageWidth = 380;
  let stageHeight = 640;

  beforeEach(async () => {
    localStorage.clear();
    resetPreviewMemory(true);
    stageWidth = 380;
    stageHeight = 640;

    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.classList.contains("preview-stage")) {
          return makeRect(stageWidth, stageHeight);
        }
        return makeRect(0, 0);
      },
    );

    const seed = createSeedState();
    useWorkspacesStore.setState({
      workspaces: structuredClone(seed.workspaces),
      activeWorkspaceId: seed.workspaces[0]?.id ?? null,
    });
    useTasksStore.setState({
      tasks: structuredClone(seed.tasks),
      ready: true,
    });
    useTranscriptStore.setState({ tasks: {} });
    useDraftsStore.setState({ drafts: {} });
    await useSettingsStore.getState().save({ locale: "zh-CN", theme: "dark" });

    useUiStore.setState({
      view: "main",
      selectedTaskId: seed.tasks[0]?.id ?? null,
      rightPanelOpen: true,
      rightTab: "preview",
      rightPanelPayload: undefined,
    });
  });

  afterEach(() => {
    cleanup();
    resetPreviewMemory(true);
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("renders empty state with detected transcript server chips, loads sandboxed iframe, and blocks unsafe protocols", async () => {
    const taskId = useUiStore.getState().selectedTaskId;
    expect(taskId).toBeTruthy();
    seedTaskTranscript(taskId as string, [
      {
        id: "tool:dev",
        seq: 1,
        ts: 1000,
        turnId: "t1",
        kind: "tool",
        itemId: "dev",
        toolKind: "execute",
        title: "pnpm dev",
        input: null,
        locations: [],
        status: "completed",
        output: {
          terminal: {
            output:
              "Local: http://localhost:5173/\nAPI: http://127.0.0.1:8080/docs",
            exitCode: 0,
          },
        },
      },
    ]);

    render(
      <TooltipProvider>
        <PreviewPanel />
        <ToastViewport />
      </TooltipProvider>,
    );

    expect(
      screen.getByRole("heading", { name: "内置浏览器预览" }),
    ).toBeTruthy();
    const chip5173 = screen.getByRole("button", { name: "localhost:5173" });
    expect(
      screen.getByRole("button", { name: "127.0.0.1:8080/docs" }),
    ).toBeTruthy();

    // Clicking detected chip navigates and mounts sandboxed iframe with no-referrer.
    fireEvent.click(chip5173);
    const iframe = screen.getByTitle(
      "网页预览：http://localhost:5173/",
    ) as HTMLIFrameElement;
    expect(iframe.getAttribute("src")).toBe("http://localhost:5173/");
    expect(iframe.getAttribute("sandbox")).toBe(PREVIEW_IFRAME_SANDBOX);
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");

    // Local URL does NOT display the external anti-embedding warning banner.
    expect(screen.queryByRole("status")).toBeNull();

    // Submitting unsafe protocols shows an alert and refuses to change iframe src.
    const addressInput = screen.getByRole("textbox", { name: "预览地址栏" });
    for (const malicious of [
      "javascript:alert(1)",
      "file:///C:/Windows/win.ini",
      "data:text/html,<h1>x</h1>",
    ]) {
      fireEvent.change(addressInput, { target: { value: malicious } });
      fireEvent.submit(addressInput.closest("form") as HTMLFormElement);
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("已阻止不安全的协议");
      expect(iframe.getAttribute("src")).toBe("http://localhost:5173/");
    }
  });

  test("supports back, forward, refresh, four viewport presets, external notice degradation, and external browser open", async () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    render(
      <TooltipProvider>
        <PreviewPanel />
        <ToastViewport />
      </TooltipProvider>,
    );

    const addressInput = screen.getByRole("textbox", { name: "预览地址栏" });
    const form = addressInput.closest("form") as HTMLFormElement;
    const backBtn = screen.getByRole("button", {
      name: "后退",
    }) as HTMLButtonElement;
    const forwardBtn = screen.getByRole("button", {
      name: "前进",
    }) as HTMLButtonElement;
    const refreshBtn = screen.getByRole("button", {
      name: "刷新页面",
    }) as HTMLButtonElement;
    const copyBtn = screen.getByRole("button", {
      name: "复制当前地址",
    }) as HTMLButtonElement;
    const externalBtn = screen.getByRole("button", {
      name: "在外部浏览器打开",
    }) as HTMLButtonElement;

    expect(backBtn.disabled).toBe(true);
    expect(forwardBtn.disabled).toBe(true);
    expect(refreshBtn.disabled).toBe(true);

    // Navigate 1 -> localhost:3000
    fireEvent.change(addressInput, { target: { value: "localhost:3000" } });
    fireEvent.submit(form);
    expect(
      screen.getByTitle("网页预览：http://localhost:3000/").getAttribute("src"),
    ).toBe("http://localhost:3000/");
    expect(backBtn.disabled).toBe(true);
    expect(refreshBtn.disabled).toBe(false);

    // Navigate 2 -> https://example.com (external site triggers embed degradation notice)
    fireEvent.change(addressInput, {
      target: { value: "https://example.com" },
    });
    fireEvent.submit(form);
    expect(
      screen.getByTitle("网页预览：https://example.com/").getAttribute("src"),
    ).toBe("https://example.com/");
    expect(backBtn.disabled).toBe(false);
    expect(forwardBtn.disabled).toBe(true);

    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("X-Frame-Options");
    fireEvent.click(within(notice).getByRole("button", { name: "外部打开" }));
    expect(openSpy).toHaveBeenCalledWith(
      "https://example.com/",
      "_blank",
      "noopener,noreferrer",
    );

    // Dismissing embed notice hides it for current URL.
    fireEvent.click(screen.getByRole("button", { name: "关闭内嵌提示" }));
    expect(screen.queryByRole("status")).toBeNull();

    // Copy current URL & external toolbar action.
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("https://example.com/");
    });
    fireEvent.click(externalBtn);
    expect(openSpy).toHaveBeenCalledTimes(2);

    // Back -> localhost:3000
    fireEvent.click(backBtn);
    expect(
      screen.getByTitle("网页预览：http://localhost:3000/").getAttribute("src"),
    ).toBe("http://localhost:3000/");
    expect(backBtn.disabled).toBe(true);
    expect(forwardBtn.disabled).toBe(false);

    // Forward -> https://example.com/
    fireEvent.click(forwardBtn);
    expect(
      screen.getByTitle("网页预览：https://example.com/").getAttribute("src"),
    ).toBe("https://example.com/");

    // Refresh increments reloadKey
    const iframeBefore = screen.getByTitle("网页预览：https://example.com/");
    const reloadBefore = Number(iframeBefore.getAttribute("data-reload-key"));
    fireEvent.click(refreshBtn);
    const iframeAfter = screen.getByTitle("网页预览：https://example.com/");
    expect(Number(iframeAfter.getAttribute("data-reload-key"))).toBe(
      reloadBefore + 1,
    );

    // Four viewport presets + ruler readout
    const ruler = screen.getByTestId("preview-ruler");
    expect(ruler.dataset.viewportPreset).toBe("auto");
    expect(ruler.textContent).toBe("自适应 · 100%");

    const desktopBtn = screen.getByRole("button", {
      name: "桌面视口 (1280px)",
    });
    fireEvent.click(desktopBtn);
    expect(desktopBtn.getAttribute("aria-pressed")).toBe("true");
    expect(ruler.dataset.viewportPreset).toBe("desktop");
    expect(ruler.dataset.logicalWidth).toBe("1280");
    expect(ruler.textContent).toContain("1280px");
    expect(screen.getByTestId("preview-frame-outer").dataset.preset).toBe(
      "desktop",
    );

    const tabletBtn = screen.getByRole("button", { name: "平板视口 (768px)" });
    fireEvent.click(tabletBtn);
    expect(tabletBtn.getAttribute("aria-pressed")).toBe("true");
    expect(ruler.dataset.logicalWidth).toBe("768");
    expect(ruler.textContent).toContain("768px");

    const mobileBtn = screen.getByRole("button", { name: "手机视口 (390px)" });
    fireEvent.click(mobileBtn);
    expect(mobileBtn.getAttribute("aria-pressed")).toBe("true");
    expect(ruler.dataset.logicalWidth).toBe("390");
    expect(ruler.textContent).toContain("390px");

    const autoBtn = screen.getByRole("button", { name: "自适应视口 (100%)" });
    fireEvent.click(autoBtn);
    expect(autoBtn.getAttribute("aria-pressed")).toBe("true");
    expect(ruler.dataset.viewportPreset).toBe("auto");

    // Iframe load error renders graceful recovery overlay
    fireEvent.error(screen.getByTitle("网页预览：https://example.com/"));
    expect(screen.getByText("页面未能加载")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(screen.queryByText("页面未能加载")).toBeNull();
  });

  test("remembers URLs per task and workspace across switches and honors rightPanelPayload.url", async () => {
    const tasks = useTasksStore.getState().tasks;
    const taskA = tasks[0];
    const taskB = tasks.find((t) => t.id !== taskA.id);
    expect(taskA && taskB).toBeTruthy();

    render(
      <TooltipProvider>
        <PreviewPanel />
      </TooltipProvider>,
    );

    const addressInput = screen.getByRole("textbox", { name: "预览地址栏" });
    const form = addressInput.closest("form") as HTMLFormElement;

    // Task A navigates to localhost:3000
    fireEvent.change(addressInput, { target: { value: "localhost:3000" } });
    fireEvent.submit(form);
    expect(getRememberedPreviewUrl(taskA.id, taskA.workspaceId)).toBe(
      "http://localhost:3000/",
    );
    // Fresh task in the same workspace inherits the workspace-level remembered URL,
    // while a fresh task in another workspace does not leak it.
    expect(getRememberedPreviewUrl("task-new-same-ws", taskA.workspaceId)).toBe(
      "http://localhost:3000/",
    );
    expect(getRememberedPreviewUrl("task-new-other-ws", "ws-other")).toBeNull();

    // Pre-seed Task B with its own remembered URL and switch to Task B
    rememberPreviewUrl(
      (taskB as NonNullable<typeof taskB>).id,
      (taskB as NonNullable<typeof taskB>).workspaceId,
      "http://127.0.0.1:4000/admin",
    );
    act(() => {
      useUiStore.getState().selectTask((taskB as NonNullable<typeof taskB>).id);
    });
    await waitFor(() => {
      expect(
        screen
          .getByTitle("网页预览：http://127.0.0.1:4000/admin")
          .getAttribute("src"),
      ).toBe("http://127.0.0.1:4000/admin");
    });

    // Switch back to Task A -> restores localhost:3000 automatically
    act(() => {
      useUiStore.getState().selectTask(taskA.id);
    });
    await waitFor(() => {
      expect(
        screen
          .getByTitle("网页预览：http://localhost:3000/")
          .getAttribute("src"),
      ).toBe("http://localhost:3000/");
    });

    // Task-level memory for Task A still wins even after Task B updated workspace memory.
    expect(getRememberedPreviewUrl(taskA.id, taskA.workspaceId)).toBe(
      "http://localhost:3000/",
    );

    // External openRightPanel("preview", { url }) navigates immediately
    act(() => {
      useUiStore
        .getState()
        .openRightPanel("preview", { url: "localhost:5173/storybook" });
    });
    await waitFor(() => {
      expect(
        screen
          .getByTitle("网页预览：http://localhost:5173/storybook")
          .getAttribute("src"),
      ).toBe("http://localhost:5173/storybook");
    });
  });

  test("disables element picker on external URLs, enables on local URLs, and cancels picking on Escape", () => {
    render(
      <TooltipProvider>
        <PreviewPanel />
        <ToastViewport />
      </TooltipProvider>,
    );

    const addressInput = screen.getByRole("textbox", { name: "预览地址栏" });
    const form = addressInput.closest("form") as HTMLFormElement;

    // External URL disables element picker and shows explicit external-site hint.
    fireEvent.change(addressInput, {
      target: { value: "https://example.com/docs" },
    });
    fireEvent.submit(form);

    const externalPickerBtn = screen.getByRole("button", {
      name: "选择元素（仅支持本地开发页面）",
    }) as HTMLButtonElement;
    expect(externalPickerBtn.disabled).toBe(true);
    expect(externalPickerBtn.getAttribute("aria-pressed")).toBe("false");

    const externalBar = screen.getByTestId("preview-picker-bar");
    expect(externalBar.dataset.channel).toBe("disabled-external");
    expect(externalBar.textContent).toContain("外网页面已禁用");

    // Local URL enables element picker; clicking toggles aria-pressed and Escape exits cleanly.
    fireEvent.change(addressInput, { target: { value: "localhost:3000" } });
    fireEvent.submit(form);

    const localPickerBtn = screen.getByRole("button", {
      name: "选择元素",
    }) as HTMLButtonElement;
    expect(localPickerBtn.disabled).toBe(false);
    expect(localPickerBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(localPickerBtn);
    const activePickerBtn = screen.getByRole("button", {
      name: "退出选择元素 (Esc)",
    });
    expect(activePickerBtn.getAttribute("aria-pressed")).toBe("true");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen
        .getByRole("button", { name: "选择元素" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
  });

  test("captures a real same-origin iframe element, redacts secrets, and appends context to current task draft without auto-sending", async () => {
    const taskId = useUiStore.getState().selectedTaskId as string;
    expect(taskId).toBeTruthy();

    useDraftsStore.getState().update(taskId, (draft) => ({
      ...draft,
      text: "请先看一下导航栏",
    }));
    const taskPromptSpy = vi.spyOn(api, "taskPrompt");
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

    render(
      <TooltipProvider>
        <PreviewPanel />
        <ToastViewport />
      </TooltipProvider>,
    );

    const addressInput = screen.getByRole("textbox", { name: "预览地址栏" });
    fireEvent.change(addressInput, {
      target: { value: "http://localhost:5173/checkout" },
    });
    fireEvent.submit(addressInput.closest("form") as HTMLFormElement);

    const iframe = screen.getByTitle(
      "网页预览：http://localhost:5173/checkout",
    ) as HTMLIFrameElement;
    const iframeDoc = iframe.contentDocument as Document;
    expect(iframeDoc).toBeTruthy();
    iframeDoc.open();
    iframeDoc.write(`<!doctype html>
      <html>
        <body>
          <main id="checkout-page">
            <button
              data-testid="checkout-cta"
              data-token="secret-token-999"
              style="display: inline-flex; padding: 8px 16px; border-radius: 8px; font-size: 14px;"
            >立即结算</button>
          </main>
        </body>
      </html>`);
    iframeDoc.close();
    const targetBtn = iframeDoc.querySelector(
      '[data-testid="checkout-cta"]',
    ) as HTMLButtonElement;
    vi.spyOn(targetBtn, "getBoundingClientRect").mockReturnValue({
      x: 40,
      y: 80,
      width: 120,
      height: 36,
      left: 40,
      top: 80,
      right: 160,
      bottom: 116,
      toJSON: () => ({}),
    });

    fireEvent.load(iframe);
    const channelBar = screen.getByTestId("preview-picker-bar");
    expect(channelBar.dataset.channel).toBe("same-origin");
    expect(channelBar.textContent).toContain("同源直连就绪");

    // Enter picking mode and click the real element inside the iframe document.
    fireEvent.click(screen.getByRole("button", { name: "选择元素" }));
    act(() => {
      targetBtn.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
    });

    const card = await screen.findByTestId("preview-picked-card");
    expect(card.textContent).toContain('[data-testid="checkout-cta"]');
    expect(card.textContent).toContain("120×36 · (40, 80)");
    expect(card.textContent).toContain("display: inline-flex");
    expect(card.textContent).not.toContain("secret-token-999");
    expect(card.textContent).toContain(REDACTED_VALUE);

    // Add a custom change request and append to draft (must NOT call api.taskPrompt).
    const noteInput = within(card).getByRole("textbox", {
      name: "补充修改要求",
    });
    fireEvent.change(noteInput, {
      target: {
        value: "这个按钮向右移动 8px，颜色跟上面的按钮保持一致",
      },
    });
    fireEvent.click(within(card).getByRole("button", { name: "添加到输入框" }));

    expect(screen.queryByTestId("preview-picked-card")).toBeNull();
    const updatedDraft = useDraftsStore.getState().drafts[taskId];
    expect(updatedDraft).toBeTruthy();
    expect(updatedDraft?.text).toContain("请先看一下导航栏");
    expect(updatedDraft?.text).toContain('[data-testid="checkout-cta"]');
    expect(updatedDraft?.text).toContain(
      "这个按钮向右移动 8px，颜色跟上面的按钮保持一致",
    );
    expect(updatedDraft?.text).not.toContain("secret-token-999");
    expect(taskPromptSpy).not.toHaveBeenCalled();
  });

  test("handles cross-origin bridge status, copies bridge snippets, validates postMessage ready/picked, and attaches PNG thumbnail to draft", async () => {
    const taskId = useUiStore.getState().selectedTaskId as string;
    const taskPromptSpy = vi.spyOn(api, "taskPrompt");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const fakeFramePostMessage = vi.fn();
    const fakeFrameWindow = {
      postMessage: fakeFramePostMessage,
    } as unknown as Window;

    render(
      <TooltipProvider>
        <PreviewPanel />
        <ToastViewport />
      </TooltipProvider>,
    );

    const addressInput = screen.getByRole("textbox", { name: "预览地址栏" });
    fireEvent.change(addressInput, {
      target: { value: "http://localhost:5173/demo" },
    });
    fireEvent.submit(addressInput.closest("form") as HTMLFormElement);

    const iframe = screen.getByTitle(
      "网页预览：http://localhost:5173/demo",
    ) as HTMLIFrameElement;
    // Simulate a true cross-origin iframe where contentDocument is inaccessible.
    Object.defineProperty(iframe, "contentDocument", {
      configurable: true,
      get: () => null,
    });
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      get: () => fakeFrameWindow,
    });

    fireEvent.load(iframe);

    const channelBar = screen.getByTestId("preview-picker-bar");
    expect(channelBar.dataset.channel).toBe("cross-origin");
    expect(channelBar.textContent).toContain(
      "跨域限制：复制本地开发页桥接脚本",
    );

    // Copy both <script> snippet and Vite dev-only plugin snippet.
    fireEvent.click(
      within(channelBar).getByRole("button", { name: "复制桥接脚本" }),
    );
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining(PREVIEW_INSPECTOR_PROTOCOL),
      );
    });
    expect(writeText.mock.calls[0][0]).toContain("<script>");

    fireEvent.click(
      within(channelBar).getByRole("button", { name: "Vite 插件" }),
    );
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(2);
    });
    expect(writeText.mock.calls[1][0]).toContain('apply: "serve"');
    expect(writeText.mock.calls[1][0]).toContain("transformIndexHtml");

    // Untrusted messages (wrong origin or wrong source) must be ignored.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://evil.example.com",
          source: fakeFrameWindow,
          data: { protocol: PREVIEW_INSPECTOR_PROTOCOL, type: "ready" },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://localhost:5173",
          source: window,
          data: { protocol: PREVIEW_INSPECTOR_PROTOCOL, type: "ready" },
        }),
      );
    });
    expect(screen.getByTestId("preview-picker-bar").dataset.channel).toBe(
      "cross-origin",
    );

    // Valid local bridge ready handshake transitions channel status honestly.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://localhost:5173",
          source: fakeFrameWindow,
          data: {
            protocol: PREVIEW_INSPECTOR_PROTOCOL,
            type: "ready",
            pageUrl: "http://localhost:5173/demo",
          },
        }),
      );
    });
    expect(screen.getByTestId("preview-picker-bar").dataset.channel).toBe(
      "bridge-connected",
    );
    expect(screen.getByTestId("preview-picker-bar").textContent).toContain(
      "已连接开发页桥接",
    );

    // Clicking Pick Element sends typed start command to validated local origin only.
    fakeFramePostMessage.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "选择元素" }));
    expect(fakeFramePostMessage).toHaveBeenCalledWith(
      { protocol: PREVIEW_INSPECTOR_PROTOCOL, type: "start" },
      "http://localhost:5173",
    );

    // Receive picked element with valid PNG thumbnail and sensitive attr (re-redacted on host).
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://localhost:5173",
          source: fakeFrameWindow,
          data: {
            protocol: PREVIEW_INSPECTOR_PROTOCOL,
            type: "picked",
            payload: {
              selector: "#hero-cta",
              tagName: "button",
              classes: ["hero-btn"],
              textSummary: "Start trial",
              outerHtml:
                '<button id="hero-cta" data-secret="bridge-secret-42">Start trial</button>',
              computedStyles: {
                display: "flex",
                borderRadius: "10px",
              },
              boundingRect: { x: 20, y: 60, width: 140, height: 40 },
              viewport: { width: 1280, height: 800 },
              pageUrl: "http://localhost:5173/demo",
              previewImage: {
                mimeType: "image/png",
                dataBase64: SAMPLE_PNG_BASE64,
                width: 140,
                height: 40,
              },
            },
          },
        }),
      );
    });

    const card = await screen.findByTestId("preview-picked-card");
    expect(card.textContent).toContain("#hero-cta");
    expect(card.textContent).not.toContain("bridge-secret-42");
    expect(card.textContent).toContain(REDACTED_VALUE);
    const thumb = within(card).getByAltText("选中元素区域预览图");
    expect(thumb.getAttribute("src")).toBe(
      `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
    );

    // Switch live to English to confirm picker card and status controls localize cleanly.
    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });
    expect(
      within(card).getByRole("button", { name: "Add to input" }),
    ).toBeTruthy();

    fireEvent.click(within(card).getByRole("button", { name: "Add to input" }));
    const draft = useDraftsStore.getState().drafts[taskId];
    expect(draft?.text).toContain("#hero-cta");
    expect(draft?.text).not.toContain("bridge-secret-42");
    expect(draft?.images).toHaveLength(1);
    expect(draft?.images[0]).toMatchObject({
      mimeType: "image/png",
      dataBase64: SAMPLE_PNG_BASE64,
    });
    expect(taskPromptSpy).not.toHaveBeenCalled();
  });
});
