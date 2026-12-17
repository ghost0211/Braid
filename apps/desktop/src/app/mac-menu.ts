import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useEffectEvent, useRef } from "react";
import { isMac } from "../lib/platform";
import { reportError } from "./actions";

interface Command {
  text: string;
  enabled?: boolean;
  run: () => unknown;
}

type Group = "app" | "file" | "view" | "help";
type Commands = Record<Group, Command[]>;

async function install(
  commands: Commands,
  select: (group: Group, index: number) => void,
) {
  const { Menu, MenuItem, Submenu } = await import("@tauri-apps/api/menu");
  const menu = await Menu.default();
  // Tauri's macOS default order is App, File, Edit, View, Window, Help.
  // Keep the native responders for editing, window management and quitting.
  const [app, file, , view, , help] = await menu.items();
  const targets = { app, file, view, help };
  const groups = await Promise.all(
    (Object.keys(targets) as Group[]).map(async (group) => {
      const target = targets[group];
      if (!(target instanceof Submenu))
        throw new Error(`Missing macOS submenu: ${group}`);
      const entries = await Promise.all(
        commands[group].map(async ({ text, enabled = true }, index) => {
          const item = await MenuItem.new({
            text,
            enabled,
            action: () => select(group, index),
          });
          return { item, group, index, text, enabled };
        }),
      );
      const items = entries.map(({ item }) => item);
      if (group === "file" || group === "view") {
        await target.insert([...items, { item: "Separator" }], 0);
      } else {
        await target.insert(items, group === "app" ? 1 : 0);
      }
      return entries;
    }),
  );
  await menu.setAsAppMenu();
  return groups.flat();
}

/** Bind the native menu once while keeping its actions and labels in sync with the titlebar. */
export function useMacMenu(commands: Commands) {
  const native = isMac && isTauri();
  const installed = useRef<ReturnType<typeof install> | null>(null);
  const select = useEffectEvent(async (group: Group, index: number) => {
    try {
      const win = getCurrentWindow();
      await win.show();
      await win.unminimize();
      await win.setFocus();
      const command = commands[group][index];
      if (command.enabled !== false) await command.run();
    } catch (error) {
      reportError(error);
    }
  });

  useEffect(() => {
    if (!native) return;
    let cancelled = false;
    installed.current ??= install(commands, select);
    void installed.current
      .then(async (entries) => {
        if (cancelled) return;
        const updates: Promise<void>[] = [];
        for (const entry of entries) {
          const { text, enabled = true } = commands[entry.group][entry.index];
          if (entry.text !== text) updates.push(entry.item.setText(text));
          if (entry.enabled !== enabled)
            updates.push(entry.item.setEnabled(enabled));
          entry.text = text;
          entry.enabled = enabled;
        }
        await Promise.all(updates);
      })
      .catch((error) => {
        if (!cancelled) reportError(error);
      });
    return () => {
      cancelled = true;
    };
  }, [native, commands]);

  return native;
}
