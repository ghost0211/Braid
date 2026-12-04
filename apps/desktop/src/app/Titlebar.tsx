import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Minus, PanelLeft, Square, X } from "lucide-react";
import { IconButton } from "../components/ui";
import { useApprovalsStore } from "../stores/approvals";
import { useUiStore } from "../stores/ui";
import { reportError } from "./actions";

function WindowControls() {
  const native = isTauri();
  function act(action: "minimize" | "toggleMaximize" | "close") {
    if (native) void getCurrentWindow()[action]().catch(reportError);
  }
  return (
    <fieldset className="window-controls" aria-label="窗口控制">
      <IconButton
        label="最小化窗口"
        aria-disabled={!native}
        onClick={() => act("minimize")}
      >
        <Minus size={14} />
      </IconButton>
      <IconButton
        label="切换窗口最大化"
        aria-disabled={!native}
        onClick={() => act("toggleMaximize")}
      >
        <Square size={11} />
      </IconButton>
      <IconButton
        label="关闭窗口"
        aria-disabled={!native}
        className="window-close"
        onClick={() => act("close")}
      >
        <X size={14} />
      </IconButton>
    </fieldset>
  );
}

/** Minimal 36px draggable top window bar with sidebar toggle and window controls. */
export function Titlebar() {
  const toggleSidebar = useUiStore((state) => state.toggleSidebar);
  const pendingCount = useApprovalsStore((state) => state.pending.length);
  const setInboxOpen = useApprovalsStore((state) => state.setInboxOpen);

  return (
    <header className="titlebar" data-tauri-drag-region>
      <div className="titlebar-rail-slot" data-tauri-drag-region>
        <IconButton
          label="切换任务侧栏"
          className="titlebar-toggle"
          onClick={toggleSidebar}
        >
          <PanelLeft size={15} />
        </IconButton>
      </div>
      <div className="titlebar-drag-space" data-tauri-drag-region />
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
      <WindowControls />
    </header>
  );
}
