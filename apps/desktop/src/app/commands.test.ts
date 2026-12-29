import { expect, test, vi } from "vitest";
import {
  BOTS_NEW_COMMAND_ID,
  BOTS_OPEN_COMMAND_ID,
  BOTS_STOP_ALL_COMMAND_ID,
  commandSearchFields,
  getCommands,
  matchPalette,
  parsePaletteQuery,
  registerBotCommands,
  registerCommand,
  subscribeCommands,
} from "./commands";

test("registers commands, publishes changes and provides cleanup", () => {
  const changed = vi.fn();
  const unsubscribe = subscribeCommands(changed);
  const command = {
    id: "test.settings",
    title: "打开设置",
    keywords: ["appearance"],
    run: vi.fn(),
  };
  const dispose = registerCommand(command);
  expect(getCommands()).toContain(command);
  expect(() => registerCommand(command)).toThrow(/already registered/);
  getCommands()
    .find((item) => item.id === command.id)
    ?.run();
  expect(command.run).toHaveBeenCalledOnce();
  dispose();
  unsubscribe();
  expect(getCommands()).not.toContain(command);
  expect(changed).toHaveBeenCalledTimes(2);
});

test("splits prefix-scoped queries and ranks mixed-language fuzzy matches", () => {
  expect(parsePaletteQuery("  >  sEt ")).toEqual({
    scope: "command",
    query: "sEt",
  });
  expect(parsePaletteQuery("#登录")).toEqual({ scope: "task", query: "登录" });
  expect(parsePaletteQuery("@ Braid")).toEqual({
    scope: "workspace",
    query: "Braid",
  });
  expect(parsePaletteQuery("OTP")).toEqual({ scope: "all", query: "OTP" });
  expect(
    matchPalette("登程 otp", "重构登录流程支持 OTP", "agy"),
  ).toBeGreaterThan(0);
  expect(matchPalette("login", "login-flow")).toBeGreaterThan(
    matchPalette("login", "logging-in"),
  );
  expect(matchPalette("opt", "重构登录流程支持 OTP")).toBe(0);
});

test("registers bilingual Bot shell commands and cleans them up on dispose", () => {
  const dispose = registerBotCommands();
  const registered = getCommands();
  const openCmd = registered.find((item) => item.id === BOTS_OPEN_COMMAND_ID);
  const newCmd = registered.find((item) => item.id === BOTS_NEW_COMMAND_ID);
  const stopAllCmd = registered.find(
    (item) => item.id === BOTS_STOP_ALL_COMMAND_ID,
  );

  expect(openCmd).toBeTruthy();
  expect(newCmd).toBeTruthy();
  expect(stopAllCmd).toBeTruthy();
  if (!openCmd || !newCmd || !stopAllCmd) throw new Error("missing bot cmds");

  expect(matchPalette("bots", ...commandSearchFields(openCmd))).toBeGreaterThan(
    0,
  );
  expect(
    matchPalette("新建 bot", ...commandSearchFields(newCmd)),
  ).toBeGreaterThan(0);
  expect(
    matchPalette("stop all bots", ...commandSearchFields(stopAllCmd)),
  ).toBeGreaterThan(0);

  dispose();
  expect(
    getCommands().some(
      (item) =>
        item.id === BOTS_OPEN_COMMAND_ID ||
        item.id === BOTS_NEW_COMMAND_ID ||
        item.id === BOTS_STOP_ALL_COMMAND_ID,
    ),
  ).toBe(false);
});
