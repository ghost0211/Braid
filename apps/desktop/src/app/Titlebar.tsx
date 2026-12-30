import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowDownToLine,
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
import { DropdownMenu, IconButton, Popover, toast } from "../components/ui";
import { ApprovalInbox, usePendingInboxCount } from "../features/approvals";
import { openImportSessions } from "../features/import-sessions/import-sessions-state";
import { useUpdaterStore } from "../features/updater";
import { t, useT } from "../i18n";
import { api, isMockApi } from "../lib/ipc";
import { isMac, platformShortcut, shortcutLabel } from "../lib/platform";
import { useApprovalsStore } from "../stores/approvals";
import { useSkinsStore } from "../stores/skins";
import {
  isDesktopSidebarVisible,
  useSelectedTask,
  useUiStore,
} from "../stores/ui";
import { isScratchWorkspace } from "../stores/workspaces";
import { addWorkspace, newTask, reportError } from "./actions";
import {
  COMPACT_MENU_BREAKPOINT,
  isNarrowViewport,
  isSidebarAutoCollapsedForRightPanel,
} from "./breakpoints";
import { MacFullscreenControls } from "./MacFullscreenControls";
import { useMacMenu } from "./mac-menu";
import {
  hasSelectableActiveZone,
  selectActiveSelectionZone,
} from "./selection-scope";

type EditCommand = "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll";

interface CapturedEditContext {
  element: HTMLElement | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  selectedText: string;
}

interface EditMenuCapabilities {
  undo: boolean;
  redo: boolean;
  cut: boolean;
  copy: boolean;
  paste: boolean;
  selectAll: boolean;
}

const EMPTY_EDIT_CAPABILITIES: EditMenuCapabilities = {
  undo: false,
  redo: false,
  cut: false,
  copy: false,
  paste: false,
  selectAll: false,
};

function queryNativeCommandEnabled(command: "undo" | "redo"): boolean | null {
  if (typeof document.queryCommandEnabled !== "function") return null;
  try {
    return document.queryCommandEnabled(command);
  } catch {
    return null;
  }
}

function computeEditCapabilities(
  ctx: CapturedEditContext,
): EditMenuCapabilities {
  const el = ctx.element;
  const isInput = isTextInputElement(el);
  const isWritableInput = isInput && !el.readOnly && !el.disabled;
  const isWritableEditable = isWritableInput || Boolean(el?.isContentEditable);
  const hasSelection = ctx.selectedText.length > 0;
  const hasNativeTarget = isInput || Boolean(el?.isContentEditable);
  const hasEditableContent = isInput
    ? el.value.length > 0
    : Boolean(el?.isContentEditable && (el.textContent?.length ?? 0) > 0);

  let undo = false;
  let redo = false;
  if (isWritableEditable) {
    const activeMatches = document.activeElement === el;
    const nativeUndo = activeMatches ? queryNativeCommandEnabled("undo") : null;
    const nativeRedo = activeMatches ? queryNativeCommandEnabled("redo") : null;
    undo = nativeUndo ?? true;
    redo = nativeRedo ?? true;
  }

  return {
    undo,
    redo,
    cut: isWritableEditable && hasSelection,
    copy: hasSelection,
    paste: isWritableEditable,
    selectAll: hasNativeTarget
      ? hasEditableContent
      : hasSelectableActiveZone(el),
  };
}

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
    if (!selectActiveSelectionZone(target)) {
      document.execCommand?.("selectAll");
    }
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
      toast(t("titlebar.edit.pasteHint"));
    }
  }
}

function MenuShortcut({ children }: { children: ReactNode }) {
  const label =
    typeof children === "string"
      ? shortcutLabel(platformShortcut(children))
      : children;
  return <span className="titlebar-menu-shortcut">{label}</span>;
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
  const tr = useT();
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
      aria-label={tr("titlebar.windowControls")}
      data-tauri-drag-region="false"
    >
      <IconButton
        label={tr("titlebar.minimize")}
        aria-disabled={!native}
        className="window-control-btn"
        data-tauri-drag-region="false"
        onClick={() => act("minimize")}
      >
        <WindowMinimizeIcon />
      </IconButton>
      <IconButton
        label={maximized ? tr("titlebar.restore") : tr("titlebar.maximize")}
        aria-disabled={!native}
        className="window-control-btn"
        data-tauri-drag-region="false"
        data-maximized={maximized ? "true" : "false"}
        onClick={() => void toggleMaximize()}
      >
        {maximized ? <WindowRestoreIcon /> : <WindowMaximizeIcon />}
      </IconButton>
      <IconButton
        label={tr("titlebar.close")}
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
  const tr = useT();
  const viewportWidth = useSyncExternalStore(
    subscribeViewport,
    getViewportWidth,
  );
  const compactMenus = viewportWidth < COMPACT_MENU_BREAKPOINT;
  const narrowSidebar = isNarrowViewport(viewportWidth);

  const view = useUiStore((state) => state.view);
  const sidebarCollapsed = useUiStore((state) => state.sidebarCollapsed);
  const sidebarMobileOpen = useUiStore((state) => state.sidebarMobileOpen);
  const wideViewSidebarExpanded = useUiStore(
    (state) => state.wideViewSidebarExpanded,
  );
  const approvalInboxAnchor = useUiStore((state) => state.approvalInboxAnchor);
  const setApprovalInboxAnchor = useUiStore(
    (state) => state.setApprovalInboxAnchor,
  );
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
  const canToggleRightPanel = Boolean(selectedTask);
  const hasTaskDiff = Boolean(
    selectedTask &&
      (selectedTask.diffStats.files > 0 ||
        selectedTask.diffStats.additions > 0 ||
        selectedTask.diffStats.deletions > 0),
  );
  const canReview = Boolean(selectedTask) && !isScratch && hasTaskDiff;

  const rightPanelVisible =
    view === "main" && canToggleRightPanel && rightPanelOpen;
  const rightPanelAutoCollapsed = isSidebarAutoCollapsedForRightPanel(
    rightPanelVisible,
    viewportWidth,
  );
  const sidebarVisible =
    narrowSidebar || rightPanelAutoCollapsed
      ? sidebarMobileOpen
      : isDesktopSidebarVisible(
          { view, sidebarCollapsed, wideViewSidebarExpanded },
          viewportWidth,
        );

  const pendingCount = usePendingInboxCount();
  const inboxOpen = useApprovalsStore((state) => state.inboxOpen);
  const setInboxOpen = useApprovalsStore((state) => state.setInboxOpen);
  const titlebarInboxOpen = inboxOpen && approvalInboxAnchor === "titlebar";
  const showApprovalPill = pendingCount > 0 || titlebarInboxOpen;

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
  const capturedByPointerRef = useRef(false);
  const [editCapabilities, setEditCapabilities] =
    useState<EditMenuCapabilities>(EMPTY_EDIT_CAPABILITIES);
  const skipEditCloseFocusRef = useRef(false);

  function refreshEditContext(source: "pointer" | "open") {
    if (source === "pointer") {
      const captured = captureEditContext();
      editContextRef.current = captured;
      setEditCapabilities(computeEditCapabilities(captured));
      capturedByPointerRef.current = true;
      return;
    }
    if (capturedByPointerRef.current) {
      capturedByPointerRef.current = false;
      return;
    }
    const captured = captureEditContext();
    editContextRef.current = captured;
    setEditCapabilities(computeEditCapabilities(captured));
  }

  async function handleExportDiagnostics() {
    try {
      const exportPath = await api.diagnosticsExport();
      const copied = await copyText(exportPath);
      if (copied) {
        toast(tr("titlebar.diagnosticsExportCopied", { path: exportPath }));
      } else {
        toast(tr("titlebar.diagnosticsExported", { path: exportPath }));
      }
    } catch (error) {
      reportError(error);
    }
  }

  async function handleOpenDir(target: "data" | "logs") {
    try {
      await api.diagnosticsOpenDir(target);
      if (isMockApi) {
        toast(
          tr("titlebar.mockOpenDir", {
            target:
              target === "logs"
                ? tr("titlebar.dir.logs")
                : tr("titlebar.dir.data"),
          }),
        );
      }
    } catch (error) {
      reportError(error);
    }
  }

  function handleExit() {
    if (isTauri() && !isMockApi) {
      void api.appExit().catch(reportError);
      return;
    }
    toast(tr("titlebar.browserExitHint"));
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

  async function handleRestoreDefaultSkin() {
    try {
      await useSkinsStore.getState().restoreDefault();
      toast(tr("skins.toast.restoredDefault"));
    } catch (error) {
      reportError(error);
    }
  }

  function handleEditSelect(command: EditCommand) {
    skipEditCloseFocusRef.current = true;
    const captured = editContextRef.current;
    window.setTimeout(() => {
      void runEditCommand(command, captured).catch(reportError);
    }, 0);
  }

  const nativeMenu = useMacMenu({
    app: [
      { text: tr("nav.settings"), run: () => openSettings() },
      {
        text: tr("titlebar.file.checkUpdates"),
        run: () => checkForUpdates({ openDialog: true }),
      },
    ],
    file: [
      { text: tr("titlebar.file.newChat"), run: () => newTask() },
      { text: tr("titlebar.file.addProject"), run: () => addWorkspace() },
      { text: tr("titlebar.file.importSessions"), run: openImportSessions },
      {
        text: tr("titlebar.file.exportDiagnostics"),
        run: handleExportDiagnostics,
      },
    ],
    view: [
      {
        text: tr(
          sidebarVisible ? "titlebar.hideSidebar" : "titlebar.showSidebar",
        ),
        run: toggleSidebar,
      },
      {
        text: tr(
          rightPanelVisible
            ? "titlebar.hideRightPanel"
            : "titlebar.showRightPanel",
        ),
        enabled: canToggleRightPanel,
        run: handleToggleRightPanel,
      },
      { text: tr("titlebar.view.board"), run: () => setView("board") },
      {
        text: tr("titlebar.view.review"),
        enabled: canReview,
        run: () => setView("review"),
      },
      { text: tr("titlebar.view.palette"), run: () => setPaletteOpen(true) },
      {
        text: tr("titlebar.view.resetSkin"),
        run: () => handleRestoreDefaultSkin(),
      },
    ],
    help: [
      {
        text: tr("titlebar.help.shortcuts"),
        run: () => openSettings("shortcuts"),
      },
      {
        text: tr("titlebar.help.openDataDir"),
        run: () => handleOpenDir("data"),
      },
      {
        text: tr("titlebar.help.openLogsDir"),
        run: () => handleOpenDir("logs"),
      },
    ],
  });

  const fileItems = (
    <>
      <DropdownMenu.Item className="ui-menu-item" onSelect={() => newTask()}>
        <span>{tr("titlebar.file.newChat")}</span>
        <MenuShortcut>Ctrl+N</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => void addWorkspace().catch(reportError)}
      >
        <span>{tr("titlebar.file.addProject")}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item className="ui-menu-item" onSelect={openImportSessions}>
        <span>{tr("titlebar.file.importSessions")}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => void handleExportDiagnostics()}
      >
        <span>{tr("titlebar.file.exportDiagnostics")}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Item onSelect={handleExit}>
        {tr("titlebar.file.exit")}
      </DropdownMenu.Item>
    </>
  );

  const editItems = (
    <>
      <DropdownMenu.Item
        className="ui-menu-item"
        disabled={!editCapabilities.undo}
        onSelect={() => handleEditSelect("undo")}
      >
        <span>{tr("titlebar.edit.undo")}</span>
        <MenuShortcut>Ctrl+Z</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        disabled={!editCapabilities.redo}
        onSelect={() => handleEditSelect("redo")}
      >
        <span>{tr("titlebar.edit.redo")}</span>
        <MenuShortcut>{isMac ? "Ctrl+Shift+Z" : "Ctrl+Y"}</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Item
        className="ui-menu-item"
        disabled={!editCapabilities.cut}
        onSelect={() => handleEditSelect("cut")}
      >
        <span>{tr("titlebar.edit.cut")}</span>
        <MenuShortcut>Ctrl+X</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        disabled={!editCapabilities.copy}
        onSelect={() => handleEditSelect("copy")}
      >
        <span>{tr("titlebar.edit.copy")}</span>
        <MenuShortcut>Ctrl+C</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        disabled={!editCapabilities.paste}
        onSelect={() => handleEditSelect("paste")}
      >
        <span>{tr("titlebar.edit.paste")}</span>
        <MenuShortcut>Ctrl+V</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        disabled={!editCapabilities.selectAll}
        onSelect={() => handleEditSelect("selectAll")}
      >
        <span>{tr("titlebar.edit.selectAll")}</span>
        <MenuShortcut>Ctrl+A</MenuShortcut>
      </DropdownMenu.Item>
    </>
  );

  const viewItems = (
    <>
      <DropdownMenu.Item className="ui-menu-item" onSelect={toggleSidebar}>
        <span>
          {sidebarVisible
            ? tr("titlebar.hideSidebar")
            : tr("titlebar.showSidebar")}
        </span>
        <MenuShortcut>Ctrl+B</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        disabled={!canToggleRightPanel}
        onSelect={handleToggleRightPanel}
      >
        <span>
          {rightPanelVisible
            ? tr("titlebar.hideRightPanel")
            : tr("titlebar.showRightPanel")}
        </span>
        <MenuShortcut>Ctrl+Alt+B</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => setView("board")}
      >
        <span>{tr("titlebar.view.board")}</span>
        <MenuShortcut>Ctrl+Shift+B</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        disabled={!canReview}
        onSelect={() => {
          if (canReview) setView("review");
        }}
      >
        <span>{tr("titlebar.view.review")}</span>
        <MenuShortcut>Ctrl+Shift+R</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => setPaletteOpen(true)}
      >
        <span>{tr("titlebar.view.palette")}</span>
        <MenuShortcut>Ctrl+K</MenuShortcut>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => void handleRestoreDefaultSkin()}
      >
        <span>{tr("titlebar.view.resetSkin")}</span>
      </DropdownMenu.Item>
    </>
  );

  const helpItems = (
    <>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => openSettings("shortcuts")}
      >
        <span>{tr("titlebar.help.shortcuts")}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => void handleOpenDir("data")}
      >
        <span>{tr("titlebar.help.openDataDir")}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => void handleOpenDir("logs")}
      >
        <span>{tr("titlebar.help.openLogsDir")}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Separator className="ui-menu-separator" />
      <DropdownMenu.Item
        className="ui-menu-item"
        onSelect={() => void checkForUpdates({ openDialog: true })}
      >
        <span>{tr("titlebar.file.checkUpdates")}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item className="ui-menu-item" onSelect={openAbout}>
        <span>{tr("titlebar.help.about")}</span>
      </DropdownMenu.Item>
    </>
  );

  const showUpdatePill =
    (updaterStatus === "available" && Boolean(updateInfo)) ||
    updaterStatus === "downloading" ||
    updaterStatus === "installing";

  const updatePillText =
    updaterStatus === "installing"
      ? tr("titlebar.update.installing")
      : updaterStatus === "downloading"
        ? updateProgress?.percent !== null &&
          updateProgress?.percent !== undefined
          ? tr("titlebar.update.downloadingPercent", {
              percent: updateProgress.percent,
            })
          : tr("titlebar.update.downloading")
        : tr("titlebar.update.newVersion", {
            version: updateInfo?.version ?? "",
          });

  return (
    <header
      className="titlebar"
      data-macos={isMac || undefined}
      data-tauri-drag-region
    >
      {isMac && isTauri() && <MacFullscreenControls />}
      <div className="titlebar-left" data-tauri-drag-region>
        <div className="titlebar-rail-slot" data-tauri-drag-region>
          <IconButton
            label={
              sidebarVisible
                ? tr("titlebar.hideSidebar")
                : tr("titlebar.showSidebar")
            }
            className="titlebar-toggle"
            data-active={sidebarVisible || undefined}
            data-tauri-drag-region="false"
            onClick={toggleSidebar}
          >
            <PanelLeft size={15} aria-hidden="true" />
          </IconButton>
        </div>

        <fieldset
          className="titlebar-nav"
          aria-label={tr("titlebar.navHistory")}
          data-tauri-drag-region="false"
        >
          <IconButton
            label={tr("titlebar.back")}
            className="titlebar-nav-btn"
            disabled={!canGoBack}
            data-tauri-drag-region="false"
            onClick={goBack}
          >
            <ChevronLeft size={15} aria-hidden="true" />
          </IconButton>
          <IconButton
            label={tr("titlebar.forward")}
            className="titlebar-nav-btn"
            disabled={!canGoForward}
            data-tauri-drag-region="false"
            onClick={goForward}
          >
            <ChevronRight size={15} aria-hidden="true" />
          </IconButton>
        </fieldset>

        {!nativeMenu && (
          <nav
            className="titlebar-menus"
            aria-label={tr("titlebar.appMenu")}
            data-tauri-drag-region="false"
          >
            {compactMenus ? (
              <DropdownMenu.Root
                onOpenChange={(open) => {
                  if (open) refreshEditContext("open");
                  else capturedByPointerRef.current = false;
                }}
              >
                <DropdownMenu.Trigger asChild>
                  <IconButton
                    label={tr("titlebar.openAppMenu")}
                    className="titlebar-nav-btn"
                    data-tauri-drag-region="false"
                    onPointerDown={() => refreshEditContext("pointer")}
                  >
                    <Menu size={15} aria-hidden="true" />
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
                      <span>{tr("titlebar.menu.file")}</span>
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
                      <span>{tr("titlebar.menu.edit")}</span>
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
                      <span>{tr("titlebar.menu.view")}</span>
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
                      <span>{tr("titlebar.menu.help")}</span>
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
                      {tr("titlebar.menu.file")}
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
                    if (open) refreshEditContext("open");
                    else capturedByPointerRef.current = false;
                  }}
                >
                  <DropdownMenu.Trigger asChild>
                    <button
                      type="button"
                      className="titlebar-menu-trigger"
                      data-tauri-drag-region="false"
                      onPointerDown={() => refreshEditContext("pointer")}
                    >
                      {tr("titlebar.menu.edit")}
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
                      {tr("titlebar.menu.view")}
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
                      {tr("titlebar.menu.help")}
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
        )}
      </div>

      <div className="titlebar-drag-space" data-tauri-drag-region />

      <div className="titlebar-status-pills" data-tauri-drag-region="false">
        {showUpdatePill && (
          <button
            type="button"
            className="titlebar-update-pill"
            aria-label={tr("titlebar.update.pillAria", {
              text: updatePillText,
            })}
            title={updatePillText}
            data-tauri-drag-region="false"
            onClick={openUpdateDialog}
          >
            <ArrowDownToLine size={12} aria-hidden="true" />
            <span>{updatePillText}</span>
          </button>
        )}

        {showApprovalPill && (
          <Popover.Root
            open={titlebarInboxOpen}
            onOpenChange={(open) => {
              if (open) setApprovalInboxAnchor("titlebar");
              setInboxOpen(open);
            }}
          >
            <Popover.Trigger asChild>
              <button
                type="button"
                className={
                  pendingCount > 0
                    ? "titlebar-approval-alert"
                    : "titlebar-approval-alert titlebar-approval-alert--empty"
                }
                aria-label={
                  pendingCount > 0
                    ? tr("titlebar.approval.pillAria", { count: pendingCount })
                    : tr("approvals.badgeEmptyAria")
                }
                title={
                  pendingCount > 0
                    ? tr("titlebar.approval.pill", { count: pendingCount })
                    : tr("approvals.badgeEmptyTitle")
                }
                data-count={pendingCount}
                data-active={titlebarInboxOpen || undefined}
                data-tauri-drag-region="false"
              >
                <span className="titlebar-approval-dot" aria-hidden="true" />
                <span>
                  {pendingCount > 0
                    ? tr("titlebar.approval.pill", { count: pendingCount })
                    : tr("approvals.badgeEmptyTitle")}
                </span>
              </button>
            </Popover.Trigger>
            <Popover.Content
              side="bottom"
              align="end"
              sideOffset={6}
              data-inbox-anchor="titlebar"
              className="approval-inbox-popover approval-inbox-popover--titlebar"
              onOpenAutoFocus={(event) => event.preventDefault()}
            >
              <ApprovalInbox onClose={() => setInboxOpen(false)} />
            </Popover.Content>
          </Popover.Root>
        )}
      </div>

      {!isMac && <WindowControls />}
    </header>
  );
}
