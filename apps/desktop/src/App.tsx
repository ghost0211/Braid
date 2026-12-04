import { useEffect } from "react";
import { AppShell } from "./app/AppShell";
import { useBootstrap } from "./app/bootstrap";
import { ToastViewport, TooltipProvider } from "./components/ui";
import { bindDesktopNotifications } from "./features/notifications/desktop";
import { CommandPalette } from "./features/palette";
import { isMockApi } from "./lib/ipc";

/** Browser and Tauri entry point for the Braid shell. */
export function App() {
  useBootstrap();
  useEffect(bindDesktopNotifications, []);
  return (
    <TooltipProvider delayDuration={350}>
      <AppShell ipc={isMockApi ? "mock" : "tauri"} />
      <CommandPalette />
      <ToastViewport />
    </TooltipProvider>
  );
}
