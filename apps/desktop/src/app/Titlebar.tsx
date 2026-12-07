import type { Theme } from "@braid/protocol-ts";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowDownToLine,
  Check,
  ChevronLeft,
  ChevronRight,
  Menu,
  PanelLeft,
} from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { DropdownMenu, IconButton, toast } from "../components/ui";
import { openImportSessions } from "../features/import-sessions/ImportSessionsDialog";
import { useUpdaterStore } from "../features/updater";
import { api, isMockApi } from "../lib/ipc";
import { useApprovalsStore } from "../stores/approvals";
import { useSettingsStore } from "../stores/settings";
import { railMediaQuery, useSelectedTask, useUiStore } from "../stores/ui";
import { isScratchWorkspace } from "../stores/workspaces";
import { addWorkspace, newTask, reportError } from "./actions";

const COMPACT_MENU_BREAKPOINT = 640;

type EditCommand = "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll";

interface CapturedEditContext {
  element: HTMLElement | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  selectedText: string;
}

const themeOptions: readonly { value: Theme; label: string }[] = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

function subscribeViewport(notify: () => void) {
  window.addEventListener("resize", notify);
  return () => window.removeEventListener("resize", notify);
}

function getViewportWidth() {
  return window.innerWidth;
}

function isTextInputElement(
  element: HTMLElement | null,
): element is HTMLInputElement | HTMLTextAreaElement {
  return (
    element instanceof HTMLTextAreaElement ||
    (element instanceof HTMLInputElement &&
      !["button", "checkbox", "radio", "submit", "reset", "file"].includes(
        element.type,
      ))
  );
}

function captureEditContext(): CapturedEditContext {
  const active =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const element =
    active && active !== document.body && !active.closest(".titlebar")
      ? active
      : null;
  const selectionStart = isTextInputElement(element)
    ? element.selectionStart
    : null;
  const selectionEnd = isTextInputElement(element)
    ? element.selectionEnd
    : null;
  const selectedText =
    isTextInputElement(element) &&
    selectionStart !== null &&
    selectionEnd !== null
      ? element.value.slice(selectionStart, selectionEnd)
      : (window.getSelection()?.toString() ?? "");
  return { element, selectionStart, selectionEnd, selectedText };
}

function restoreEditFocus(ctx: CapturedEditContext): HTMLElement | null {
  const element = ctx.element;
  if (!element?.isConnected) return null;
  element.focus({ preventScroll: true });
  if (
    isTextInputElement(element) &&
    ctx.selectionStart !== null &&
    ctx.selectionEnd !== null
  ) {
    try {
      element.setSelectionRange(ctx.selectionStart, ctx.selectionEnd);
    } catch {
      /* Some input types do not support selection ranges. */
    }
  }
  return element;
}

function setNativeInputValue(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (setter) setter.call(element, value);
  else element.value = value;
}

async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* Fall back to execCommand below. */
    }
  }
  return Boolean(document.execCommand?.("copy"));
}

async function runEditCommand(command: EditCommand, ctx: CapturedEditContext) {
  const target = restoreEditFocus(ctx);

  if (command === "selectAll") {
    if (isTextInputElement(target)) {
      target.select();
      return;
    }
    document.execCommand?.("selectAll");
    return;
  }

  if (command === "undo" || command === "redo") {
    document.execCommand?.(command);
    return;
  }

  if (command === "copy") {
    const text =
      ctx.selectedText ||
      (isTextInputElement(target) &&
      target.selectionStart !== null &&
      target.selectionEnd !== null
        ? target.value.slice(target.selectionStart, target.selectionEnd)
        : (window.getSelection()?.toString() ?? ""));
    if (!text) {
      document.execCommand?.("copy");
      return;
    }
    await copyText(text);
    return;
  }

  if (command === "cut") {
    if (isTextInputElement(target) && !target.readOnly && !target.disabled) {
      const start = target.selectionStart ?? 0;
      const end = target.selectionEnd ?? start;
      const selected = target.value.slice(start, end);
      if (selected) {
        await copyText(selected);
        if (!document.execCommand?.("cut")) {
          const next = target.value.slice(0, start) + target.value.slice(end);
          setNativeInputValue(target, next);
          target.setSelectionRange(start, start);
          target.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
      return;
    }
    document.execCommand?.("cut");
    return;
  }

  if (command === "paste") {
    if (navigator.clipboard?.readText) {
      try {
        const text = await navigator.clipboard.readText();
        if (
          isTextInputElement(target) &&
          !target.readOnly &&
          !target.disabled
        ) {
          const start = target.selectionStart ?? target.value.length;
          const end = target.selectionEnd ?? start;
          if (!document.execCommand?.("insertText", false, text)) {
            const next =
              target.value.slice(0, start) + text + target.value.slice(end);
            setNativeInputValue(target, next);
            const cursor = start + text.length;
            target.setSelectionRange(cursor, cursor);
            target.dispatchEvent(new Event("input", { bubbles: true }));
          }
          return;
        }
        if (target?.isContentEditable) {
          document.execCommand?.("insertText", false, text);
          return;
        }
      } catch {
        /* Fall back to execCommand below. */
      }
    }
    const pasted = document.execCommand?.("paste");
    if (!pasted) {
      toast("请使用 Ctrl+V 粘贴剪贴板内容");
    }
  }
}

function MenuShortcut({ children }: { children: ReactNode }) {
  return <span className="titlebar-menu-shortcut">{children}</span>;
}

function WindowMinimizeIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M2 6h8"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function WindowMaximizeIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
      data-window-icon="maximize"
    >
      <rect
        x="2"
        y="2"
        width="8"
        height="8"
        rx="1"
        stroke="currentColor"
        strokeWidth="1.2"
      />
    </svg>
  );
}

function WindowRestoreIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
      data-window-icon="restore"
    >
      <rect
        x="1.75"
        y="3.75"
        width="6.5"
        height="6.5"
        rx="0.9"
        stroke="currentColor"
        strokeWidth="1.15"
      />
      <path
        d="M3.75 3.75V2.65C3.75 2.15 4.15 1.75 4.65 1.75H9.35C9.85 1.75 10.25 2.15 10.25 2.65V7.35C10.25 7.85 9.85 8.25 9.35 8.25H8.25"
        stroke="currentColor"
        strokeWidth="1.15"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function WindowCloseIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M2.5 2.5l7 7M9.5 2.5l-7 7"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function WindowControls() {
  const native = isTauri();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!native) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const win = getCurrentWindow();

    const syncMaximized = () => {
      void win
        .isMaximized()
        .then((next) => {
          if (!disposed) setMaximized(next);
        })
        .catch(() => undefined);
    };

    syncMaximized();
    void win
      .onResized(() => {
        syncMaximized();
      })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [native]);

  function act(action: "minimize" | "close") {
    if (native) void getCurrentWindow()[action]().catch(reportError);
  }

  async function toggleMaximize() {
    if (!native) return;
    try {
      const win = getCurrentWindow();
      await win.toggleMaximize();
      setMaximized(await win.isMaximized());
    } catch (error) {
      reportError(error);
    }
  }

  return (
    <fieldset
      className="window-controls"
      aria-label="窗口控制"
      data-tauri-drag-region="false"
    >
      <IconButton
        label="最小化窗口"
        aria-disabled={!native}
        className="window-control-btn"
        data-tauri-drag-region="false"
        onClick={() => act("minimize")}
      >
        <WindowMinimizeIcon />
      </IconButton>
      <IconButton
        label={maximized ? "还原窗口" : "最大化窗口"}
        aria-disabled={!native}
        className="window-control-btn"
        data-tauri-drag-region="false"
        data-maximized={maximized ? "true" : "false"}
        onClick={() => void toggleMaximize()}
      >
        {maximized ? <WindowRestoreIcon /> : <WindowMaximizeIcon />}
      </IconButton>
      <IconButton
        label="关闭窗口"
        aria-disabled={!native}
        className="window-control-btn window-close"
        data-tauri-drag-region="false"
        onClick={() => act("close")}
      >
        <WindowCloseIcon />
      </IconButton>
    </fieldset>
  );
}

/** Draggable top window bar with navigation controls, native-style menus, status pills, and window buttons. */
export function Titlebar() {
  const viewportWidth = useSyncExternalStore(
    subscribeViewport,
    getViewportWidth,
  );
  const compactMenus = viewportWidth < COMPACT_MENU_BREAKPOINT;
  const narrowSidebar =
    typeof window !== "undefined" &&
    Boolean(window.matchMedia?.(railMediaQuery).matches);

  const view = useUiStore((state) => state.view);
  const sidebarCollapsed = useUiStore((state) => state.sidebarCollapsed);
  const sidebarMobileOpen = useUiStore((state) => state.sidebarMobileOpen);
  const rightPanelOpen = useUiStore((state) => state.rightPanelOpen);
  const canGoBack = useUiStore((state) => state.canGoBack);
  const canGoForward = useUiStore((state) => state.canGoForward);
  const toggleSidebar = useUiStore((state) => state.toggleSidebar);
  const toggleRightPanel = useUiStore((state) => state.toggleRightPanel);
  const goBack = useUiStore((state) => state.goBack);
  const goForward = useUiStore((state) => state.goForward);
  const setView = useUiStore((state) => state.setView);
  const openSettings = useUiStore((state) => state.openSettings);
  const setPaletteOpen = useUiStore((state) => state.setPaletteOpen);

  const selectedTask = useSelectedTask();
  const isScratch = selectedTask
    ? isScratchWorkspace(selectedTask.workspaceId)
    : false;
  const canToggleRightPanel = Boolean(selectedTask) && !isScratch;
  const hasTaskDiff = Boolean(
    selectedTask &&
      (selectedTask.diffStats.files > 0 ||
        selectedTask.diffStats.additions > 0 ||
        selectedTask.diffStats.deletions > 0),
  );
  const canReview = Boolean(selectedTask) && !isScratch && hasTaskDiff;

  const sidebarVisible = narrowSidebar ? sidebarMobileOpen : !sidebarCollapsed;
  const rightPanelVisible =
    view === "main" && canToggleRightPanel && rightPanelOpen;

  const theme = useSettingsStore((state) => state.settings.theme);
  const setTheme = useSettingsStore((state) => state.setTheme);

  const pendingCount = useApprovalsStore((state) => state.pending.length);
  const setInboxOpen = useApprovalsStore((state) => state.setInboxOpen);

  const updaterStatus = useUpdaterStore((state) => state.status);
  const updateInfo = useUpdaterStore((state) => state.updateInfo);
  const updateProgress = useUpdaterStore((state) => state.progress);
  const checkForUpdates = useUpdaterStore((state) => state.checkForUpdates);
  const openUpdateDialog = useUpdaterStore((state) => state.openDialog);
  const openAbout = useUpdaterStore((state) => state.openAbout);

  const editContextRef = useRef<CapturedEditContext>({
    element: null,
    selectionStart: null,
    selectionEnd: null,
    selectedText: "",
  });
  const skipEditCloseFocusRef = useRef(false);

  async function handleExportDiagnostics() {
    try {
      const exportPath = await api.diagnosticsExport();
      const copied = await copyText(exportPath);
      if (copied) {
        toast(`已导出脱敏诊断报告并复制路径：${exportPath}`);
      } else {
        toast(`已导出脱敏诊断报告：${exportPath}`);
      }
    } catch (error) {
      reportError(error);
    }
  }

  async function handleOpenDir(target: "data" | "logs") {
    try {
      await api.diagnosticsOpenDir(target);
      if (isMockApi) {
        toast(`Mock 模式模拟打开${target === "logs" ? "日志" : "数据"}目录`);
      }
    } catch (error) {
      reportError(error);
    }
  }

  function handleExit() {
    if (isTauri()) {
      void getCurrentWindow().close().catch(reportError);
      return;
    }
    toast("浏览器预览模式请直接关闭当前标签页");
  }

  function handleToggleRightPanel() {
    if (!canToggleRightPanel) return;
    if (view !== "main") {
      setView("main");
      if (!rightPanelOpen) toggleRightPanel();
      return;
    }
    toggleRightPanel();
  }

  function handleEditSelect(command: EditCommand) {
    skipEditCloseFocusRef.current = true;
    const captured = editContextRef.current;
    window.setTimeout(() => {
      void runEditCommand(command, captured).catch(reportError);
    }, 0);
  }

  const fileItems = (
    <>
      <DropdownMenu.Item className="ui-menu-item" onSelect={() => newTask()}>
        <span>新建聊天</span>
        <MenuShortcut>Ctrl+N</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => void addWorkspace().catch(reportError)}
      >
        <span>添加项目目录…</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item className="ui-menu-item" onSelect={openImportSessions}>
        <span>导入历史会话…</span>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => setView("settings")}
      >
        <span>设置</span>
        <MenuShortcut>Ctrl+,</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => void checkForUpdates({ openDialog: true })}
      >
        <span>检查更新…</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => void handleExportDiagnostics()}
      >
        <span>导出诊断包</span>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Item className="ui-menu-item" onSelect={handleExit}>
        <span>退出</span>
        <MenuShortcut>Alt+F4</MenuShortcut>
      </DropdownMenu.Item>
    </>
  );

  const editItems = (
    <>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => handleEditSelect("undo")}
      >
        <span>撤销</span>
        <MenuShortcut>Ctrl+Z</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => handleEditSelect("redo")}
      >
        <span>重做</span>
        <MenuShortcut>Ctrl+Y</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => handleEditSelect("cut")}
      >
        <span>剪切</span>
        <MenuShortcut>Ctrl+X</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => handleEditSelect("copy")}
      >
        <span>复制</span>
        <MenuShortcut>Ctrl+C</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => handleEditSelect("paste")}
      >
        <span>粘贴</span>
        <MenuShortcut>Ctrl+V</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => handleEditSelect("selectAll")}
      >
        <span>全选</span>
        <MenuShortcut>Ctrl+A</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => setPaletteOpen(true)}
      >
        <span>全局搜索</span>
        <MenuShortcut>Ctrl+K</MenuShortcut>
      </DropdownMenu.Item>
    </>
  );

  const viewItems = (
    <>
      <DropdownMenu.Item className="ui-menu-item" onSelect={toggleSidebar}>
        <span>{sidebarVisible ? "隐藏任务侧栏" : "显示任务侧栏"}</span>
        <MenuShortcut>Ctrl+B</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        disabled={!canToggleRightPanel}
        onSelect={handleToggleRightPanel}
      >
        <span>
          {rightPanelVisible ? "隐藏任务详情右面板" : "显示任务详情右面板"}
        </span>
        <MenuShortcut>Ctrl+Alt+B</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => setView("board")}
      >
        <span>任务看板</span>
        <MenuShortcut>Ctrl+Shift+B</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        disabled={!canReview}
        onSelect={() => {
          if (canReview) setView("review");
        }}
      >
        <span>全屏审阅</span>
        <MenuShortcut>Ctrl+Shift+R</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => setPaletteOpen(true)}
      >
        <span>命令面板</span>
        <MenuShortcut>Ctrl+K</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Label className="ui-menu-label">
        外观主题
      </DropdownMenu.Label>
      <DropdownMenu.RadioGroup
        value={theme}
        onValueChange={(next) =>
          void setTheme(next as Theme).catch(reportError)
        }
      >
        {themeOptions.map((option) => (
          <DropdownMenu.RadioItem
            key={option.value}
            value={option.value}
            className="ui-menu-item ui-menu-check"
          >
            <DropdownMenu.ItemIndicator>
              <Check size={13} />
            </DropdownMenu.ItemIndicator>
            <span>{option.label}</span>
          </DropdownMenu.RadioItem>
        ))}
      </DropdownMenu.RadioGroup>
    </>
  );

  const helpItems = (
    <>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => openSettings("shortcuts")}
      >
        <span>快捷键一览</span>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => void handleOpenDir("data")}
      >
        <span>打开数据目录</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => void handleOpenDir("logs")}
      >
        <span>打开日志目录</span>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => void checkForUpdates({ openDialog: true })}
      >
        <span>检查更新…</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item className="ui-menu-item" onSelect={openAbout}>
        <span>关于 Braid</span>
      </DropdownMenu.Item>
    </>
  );

  const showUpdatePill =
    (updaterStatus === "available" && Boolean(updateInfo)) ||
    updaterStatus === "downloading" ||
    updaterStatus === "installing";

  const updatePillText =
    updaterStatus === "installing"
      ? "正在安装更新…"
      : updaterStatus === "downloading"
        ? updateProgress?.percent !== null &&
          updateProgress?.percent !== undefined
          ? `下载更新 ${updateProgress.percent}%`
          : "正在下载更新…"
        : `新版本 v${updateInfo?.version ?? ""}`;

  return (
    <header className="titlebar" data-tauri-drag-region>
      <div className="titlebar-left" data-tauri-drag-region>
        <div className="titlebar-rail-slot" data-tauri-drag-region>
          <IconButton
            label={sidebarVisible ? "隐藏任务侧栏" : "显示任务侧栏"}
            className="titlebar-toggle"
            data-active={sidebarVisible || undefined}
            data-tauri-drag-region="false"
            onClick={toggleSidebar}
          >
            <PanelLeft size={15} />
          </IconButton>
        </div>

        <fieldset
          className="titlebar-nav"
          aria-label="导航历史"
          data-tauri-drag-region="false"
        >
          <IconButton
            label="后退"
            className="titlebar-nav-btn"
            disabled={!canGoBack}
            data-tauri-drag-region="false"
            onClick={goBack}
          >
            <ChevronLeft size={15} />
          </IconButton>
          <IconButton
            label="前进"
            className="titlebar-nav-btn"
            disabled={!canGoForward}
            data-tauri-drag-region="false"
            onClick={goForward}
          >
            <ChevronRight size={15} />
          </IconButton>
        </fieldset>

        <nav
          className="titlebar-menus"
          aria-label="应用菜单"
          data-tauri-drag-region="false"
        >
          {compactMenus ? (
            <DropdownMenu.Root
              onOpenChange={(open) => {
                if (open) editContextRef.current = captureEditContext();
              }}
            >
              <DropdownMenu.Trigger asChild>
                <IconButton
                  label="打开应用菜单"
                  className="titlebar-nav-btn"
                  data-tauri-drag-region="false"
                >
                  <Menu size={15} />
                </IconButton>
              </DropdownMenu.Trigger>
              <DropdownMenu.Content
                align="start"
                className="titlebar-menu-content"
                onCloseAutoFocus={(event) => {
                  if (skipEditCloseFocusRef.current) {
                    event.preventDefault();
                    skipEditCloseFocusRef.current = false;
                  }
                }}
              >
                <DropdownMenu.Sub>
                  <DropdownMenu.SubTrigger className="ui-menu-item">
                    <span>文件</span>
                    <ChevronRight
                      size={13}
                      className="titlebar-menu-chevron"
                      aria-hidden="true"
                    />
                  </DropdownMenu.SubTrigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.SubContent className="ui-menu titlebar-menu-content">
                      {fileItems}
                    </DropdownMenu.SubContent>
                  </DropdownMenu.Portal>
                </DropdownMenu.Sub>
                <DropdownMenu.Sub>
                  <DropdownMenu.SubTrigger className="ui-menu-item">
                    <span>编辑</span>
                    <ChevronRight
                      size={13}
                      className="titlebar-menu-chevron"
                      aria-hidden="true"
                    />
                  </DropdownMenu.SubTrigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.SubContent className="ui-menu titlebar-menu-content">
                      {editItems}
                    </DropdownMenu.SubContent>
                  </DropdownMenu.Portal>
                </DropdownMenu.Sub>
                <DropdownMenu.Sub>
                  <DropdownMenu.SubTrigger className="ui-menu-item">
                    <span>视图</span>
                    <ChevronRight
                      size={13}
                      className="titlebar-menu-chevron"
                      aria-hidden="true"
                    />
                  </DropdownMenu.SubTrigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.SubContent className="ui-menu titlebar-menu-content">
                      {viewItems}
                    </DropdownMenu.SubContent>
                  </DropdownMenu.Portal>
                </DropdownMenu.Sub>
                <DropdownMenu.Sub>
                  <DropdownMenu.SubTrigger className="ui-menu-item">
                    <span>帮助</span>
                    <ChevronRight
                      size={13}
                      className="titlebar-menu-chevron"
                      aria-hidden="true"
                    />
                  </DropdownMenu.SubTrigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.SubContent className="ui-menu titlebar-menu-content">
                      {helpItems}
                    </DropdownMenu.SubContent>
                  </DropdownMenu.Portal>
                </DropdownMenu.Sub>
              </DropdownMenu.Content>
            </DropdownMenu.Root>
          ) : (
            <>
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="titlebar-menu-trigger"
                    data-tauri-drag-region="false"
                  >
                    文件
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content
                  align="start"
                  className="titlebar-menu-content"
                >
                  {fileItems}
                </DropdownMenu.Content>
              </DropdownMenu.Root>

              <DropdownMenu.Root
                onOpenChange={(open) => {
                  if (open) editContextRef.current = captureEditContext();
                }}
              >
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="titlebar-menu-trigger"
                    data-tauri-drag-region="false"
                    onPointerDown={() => {
                      editContextRef.current = captureEditContext();
                    }}
                  >
                    编辑
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content
                  align="start"
                  className="titlebar-menu-content"
                  onCloseAutoFocus={(event) => {
                    if (skipEditCloseFocusRef.current) {
                      event.preventDefault();
                      skipEditCloseFocusRef.current = false;
                    }
                  }}
                >
                  {editItems}
                </DropdownMenu.Content>
              </DropdownMenu.Root>

              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="titlebar-menu-trigger"
                    data-tauri-drag-region="false"
                  >
                    视图
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content
                  align="start"
                  className="titlebar-menu-content"
                >
                  {viewItems}
                </DropdownMenu.Content>
              </DropdownMenu.Root>

              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="titlebar-menu-trigger"
                    data-tauri-drag-region="false"
                  >
                    帮助
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content
                  align="start"
                  className="titlebar-menu-content"
                >
                  {helpItems}
                </DropdownMenu.Content>
              </DropdownMenu.Root>
            </>
          )}
        </nav>
      </div>

      <div className="titlebar-drag-space" data-tauri-drag-region />

      <div className="titlebar-status-pills" data-tauri-drag-region="false">
        {showUpdatePill && (
          <button
            type="button"
            className="titlebar-update-pill"
            aria-label={`${updatePillText}，点击查看更新详情`}
            title={updatePillText}
            data-tauri-drag-region="false"
            onClick={openUpdateDialog}
          >
            <ArrowDownToLine size={12} aria-hidden="true" />
            <span>{updatePillText}</span>
          </button>
        )}

        {pendingCount > 0 && (
          <button
            type="button"
            className="titlebar-approval-alert"
            aria-label={`${pendingCount} 条待审批，点击打开审批收件箱`}
            title={`${pendingCount} 条待审批`}
            data-tauri-drag-region="false"
            onClick={() => setInboxOpen(true)}
          >
            <span className="titlebar-approval-dot" aria-hidden="true" />
            <span>{pendingCount} 待审批</span>
          </button>
        )}
      </div>

      <WindowControls />
    </header>
  );
}
