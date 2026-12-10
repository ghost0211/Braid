import { useEffect } from "react";
import { registerCommand } from "../../app/commands";
import { zhCN } from "../../i18n";
import { commandSearchSynonyms } from "../../i18n/search-keywords";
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
      title: zhCN["command.checkUpdates"],
      titleKey: "command.checkUpdates",
      keywords: commandSearchSynonyms.checkUpdates,
      run: () =>
        useUpdaterStore.getState().checkForUpdates({ openDialog: true }),
    });
    const unregisterAbout = registerCommand({
      id: "app.about",
      title: zhCN["command.about"],
      titleKey: "command.about",
      keywords: commandSearchSynonyms.about,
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
