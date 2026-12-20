import type { Locale, MessageKey } from "./types";

export const macMessages: Record<
  Locale,
  Partial<Record<MessageKey, string>>
> = {
  "zh-CN": {
    "settings.general.closeWindowDesc":
      "关闭窗口后继续运行任务和移动端网关。点程序坞图标恢复窗口，按 ⌘Q 退出。",
    "settings.general.closeToTray": "隐藏窗口并继续运行（默认）",
    "settings.remote.trayTipTitle": "建议关闭窗口后继续运行",
    "settings.remote.trayTipDesc":
      "当前关闭主窗口会退出 Braid 并断开手机连接。开启后可在后台继续提供远控服务。",
    "settings.remote.enableTrayNow": "开启后台运行",
    "settings.remote.enableTrayDone": "关闭窗口后将继续运行",
    "schedules.home.subtitle":
      "Braid 可以按计划执行检查与汇总。保持应用运行，隐藏窗口后仍可执行。",
    "updater.unsupportedTitle": "手动更新 macOS 版",
    "updater.unsupportedDesc":
      "当前 macOS 构建不提供自动更新。退出 Braid 后用新版应用替换旧版。",
  },
  en: {
    "settings.general.closeWindowDesc":
      "Keep tasks and mobile access running. Click Braid in the Dock to reopen the window or press ⌘Q to quit.",
    "settings.general.closeToTray": "Hide window and keep running (default)",
    "settings.remote.trayTipTitle": "Keep Braid running when the window closes",
    "settings.remote.trayTipDesc":
      "Closing the window currently quits Braid and disconnects your phone. Keep Braid running to maintain mobile access.",
    "settings.remote.enableTrayNow": "Keep running in background",
    "settings.remote.enableTrayDone":
      "Braid will keep running when the window closes",
    "schedules.home.subtitle":
      "Schedule recurring Agent checks and summaries. They continue while the window is hidden and Braid is running.",
    "updater.unsupportedTitle": "Update Braid for Mac manually",
    "updater.unsupportedDesc":
      "Automatic updates are unavailable in this macOS build. Quit Braid and replace the app with a newer build.",
  },
};
