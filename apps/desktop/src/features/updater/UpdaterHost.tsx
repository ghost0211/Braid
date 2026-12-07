import { useEffect } from "react";
import { registerCommand } from "../../app/commands";
import { useSettingsStore } from "../../stores/settings";
import { AboutDialog } from "./AboutDialog";
import {
  STARTUP_CHECK_DELAY_MS,
  scheduleStartupUpdateCheck,
  useUpdaterStore,
} from "./store";
import { UpdateDialog } from "./UpdateDialog";
import "./updater.css";

/** Mounts updater/about modals, startup silent update check, and palette commands. */
export function UpdaterHost() {
  useEffect(() => {
    const cancelStartup = scheduleStartupUpdateCheck(
      STARTUP_CHECK_DELAY_MS,
      () => useSettingsStore.getState().settings.autoCheckUpdates,
    );
    const unregisterCheck = registerCommand({
      id: "app.check-updates",
      title: "检查更新",
      keywords: ["update", "upgrade", "version", "更新", "升级"],
      run: () =>
        useUpdaterStore.getState().checkForUpdates({ openDialog: true }),
    });
    const unregisterAbout = registerCommand({
      id: "app.about",
      title: "关于 Braid",
      keywords: ["about", "version", "关于", "版本"],
      run: () => useUpdaterStore.getState().openAbout(),
    });
    return () => {
      cancelStartup();
      unregisterCheck();
      unregisterAbout();
    };
  }, []);

  return (
    <>
      <UpdateDialog />
      <AboutDialog />
    </>
  );
}
