import type {
  RemoteGatewayConfig,
  RemoteGatewayDevice,
  RemoteGatewayPairingTicket,
  RemoteGatewayStatus,
} from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { bindAppearance, useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { RemoteGatewaySection } from "./RemoteGatewaySection";

let unbindAppearance: (() => void) | undefined;

beforeEach(async () => {
  localStorage.clear();
  await useSettingsStore.getState().save({
    locale: "zh-CN",
    theme: "dark",
    closeToTray: true,
    onboarded: true,
  });
  useUiStore.setState({
    view: "settings",
    settingsCategory: "remote",
  });
  unbindAppearance = bindAppearance();
});

afterEach(() => {
  for (;;) {
    const dismiss = screen.queryAllByRole("button", { name: "关闭通知" })[0];
    if (!dismiss) break;
    fireEvent.click(dismiss);
  }
  unbindAppearance?.();
  unbindAppearance = undefined;
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

function renderRemoteSection() {
  return render(
    <TooltipProvider>
      <RemoteGatewaySection />
      <ToastViewport />
    </TooltipProvider>,
  );
}

test("toggles gateway on/off, validates bind mode and port, and preserves form on save error", async () => {
  let currentCfg: RemoteGatewayConfig = {
    enabled: false,
    bindMode: "tailscale",
    customBindIp: null,
    port: 7433,
    hostName: null,
    allowLan: false,
  };
  let currentStatus: RemoteGatewayStatus = {
    running: false,
    enabled: false,
    bindMode: "tailscale",
    listenAddr: null,
    baseUrl: null,
    tailscaleIp: null,
    fallbackToLoopback: false,
    fallbackReason: null,
    hostName: "Workstation-Test",
    pairedDeviceCount: 0,
    activeWsConnections: 0,
  };

  vi.spyOn(api, "gatewayConfigGet").mockImplementation(async () => ({
    ...currentCfg,
  }));
  vi.spyOn(api, "gatewayStatus").mockImplementation(async () => ({
    ...currentStatus,
  }));
  vi.spyOn(api, "gatewayDeviceList").mockResolvedValue([]);
  const setSpy = vi
    .spyOn(api, "gatewayConfigSet")
    .mockImplementation(async (next) => {
      if (next.port === 9999) {
        throw { code: "conflict", message: "端口 9999 已被其他进程占用" };
      }
      currentCfg = { ...next };
      currentStatus = {
        ...currentStatus,
        running: next.enabled,
        enabled: next.enabled,
        bindMode: next.bindMode,
        listenAddr: next.enabled ? `100.88.12.34:${next.port}` : null,
        baseUrl: next.enabled ? `http://100.88.12.34:${next.port}` : null,
        tailscaleIp: next.enabled ? "100.88.12.34" : null,
        hostName: next.hostName?.trim() || "Workstation-Test",
      };
      return { ...currentStatus };
    });

  renderRemoteSection();

  const toggle = await screen.findByRole<HTMLButtonElement>("switch", {
    name: "启用远控服务",
  });
  await waitFor(() => expect(toggle.disabled).toBe(false));
  expect(toggle.getAttribute("aria-checked")).toBe("false");

  const pairBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: "配对新设备（二维码）",
  });
  expect(pairBtn.disabled).toBe(true);

  // Enable gateway via top switch.
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  expect(screen.getByText("http://100.88.12.34:7433")).toBeTruthy();
  expect(pairBtn.disabled).toBe(false);

  // Invalid port (< 1024) fails client-side validation without calling IPC.
  const portInput = screen.getByLabelText<HTMLInputElement>("监听端口");
  fireEvent.change(portInput, { target: { value: "80" } });
  fireEvent.click(screen.getByRole("button", { name: "保存并应用" }));
  expect(screen.getByRole("alert").textContent).toContain("1024");
  expect(setSpy).toHaveBeenCalledTimes(1);

  // Custom IP mode requires valid IP literal and shows allowLan opt-in.
  fireEvent.change(portInput, { target: { value: "9999" } });
  fireEvent.click(screen.getByRole("radio", { name: /自定义 IP/ }));
  const ipInput = screen.getByLabelText<HTMLInputElement>("自定义监听 IP");
  fireEvent.change(ipInput, { target: { value: "not-an-ip" } });
  fireEvent.click(screen.getByRole("button", { name: "保存并应用" }));
  expect(screen.getByRole("alert").textContent).toContain("IP 地址格式无效");

  // Server-side save error displays cleanly WITHOUT discarding form values.
  fireEvent.change(ipInput, { target: { value: "192.168.1.25" } });
  const allowLanBox = screen.getByRole<HTMLInputElement>("checkbox", {
    name: /允许监听局域网/,
  });
  fireEvent.click(allowLanBox);
  expect(allowLanBox.checked).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "保存并应用" }));

  await waitFor(() =>
    expect(
      screen
        .getAllByRole("alert")
        .some((el) => el.textContent?.includes("端口 9999 已被其他进程占用")),
    ).toBe(true),
  );
  expect(portInput.value).toBe("9999");
  expect(ipInput.value).toBe("192.168.1.25");
  expect(allowLanBox.checked).toBe(true);

  // Fixing port succeeds and persists.
  fireEvent.change(portInput, { target: { value: "7544" } });
  fireEvent.click(screen.getByRole("button", { name: "保存并应用" }));
  await waitFor(() =>
    expect(screen.getByText("http://100.88.12.34:7544")).toBeTruthy(),
  );
  expect(setSpy).toHaveBeenLastCalledWith({
    enabled: true,
    bindMode: "custom",
    customBindIp: "192.168.1.25",
    port: 7544,
    hostName: null,
    allowLan: true,
  });
});

test("displays loopback fallback warning and close-to-tray tip with one-click enable", async () => {
  await useSettingsStore.getState().save({ closeToTray: false });

  vi.spyOn(api, "gatewayConfigGet").mockResolvedValue({
    enabled: true,
    bindMode: "tailscale",
    customBindIp: null,
    port: 7433,
    hostName: null,
    allowLan: false,
  });
  vi.spyOn(api, "gatewayStatus").mockResolvedValue({
    running: true,
    enabled: true,
    bindMode: "tailscale",
    listenAddr: "127.0.0.1:7433",
    baseUrl: "http://127.0.0.1:7433",
    tailscaleIp: null,
    fallbackToLoopback: true,
    fallbackReason: "Tailscale CLI not found on PATH",
    hostName: "Win11-Box",
    pairedDeviceCount: 0,
    activeWsConnections: 0,
  });
  vi.spyOn(api, "gatewayDeviceList").mockResolvedValue([]);

  renderRemoteSection();

  expect(await screen.findByText(/未检测到 Tailscale 虚拟网卡/)).toBeTruthy();
  expect(screen.getByText(/Tailscale CLI not found on PATH/)).toBeTruthy();

  // Tray recommendation banner appears when closeToTray is false and enables it in one click.
  expect(screen.getByText(/建议开启「关闭窗口最小化到托盘」/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "一键开启托盘常驻" }));
  await waitFor(() =>
    expect(useSettingsStore.getState().settings.closeToTray).toBe(true),
  );
  await waitFor(() =>
    expect(screen.queryByText(/建议开启「关闭窗口最小化到托盘」/)).toBeNull(),
  );
});

test("opens QR pairing dialog with safe data-URL SVG image, copy buttons, and refresh", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  vi.spyOn(api, "gatewayConfigGet").mockResolvedValue({
    enabled: true,
    bindMode: "tailscale",
    customBindIp: null,
    port: 7433,
    hostName: "Workstation-QR",
    allowLan: false,
  });
  vi.spyOn(api, "gatewayStatus").mockResolvedValue({
    running: true,
    enabled: true,
    bindMode: "tailscale",
    listenAddr: "100.88.12.34:7433",
    baseUrl: "http://100.88.12.34:7433",
    tailscaleIp: "100.88.12.34",
    fallbackToLoopback: false,
    fallbackReason: null,
    hostName: "Workstation-QR",
    pairedDeviceCount: 1,
    activeWsConnections: 1,
  });
  vi.spyOn(api, "gatewayDeviceList").mockResolvedValue([]);

  let seq = 0;
  const createPairingSpy = vi
    .spyOn(api, "gatewayCreatePairing")
    .mockImplementation(async (): Promise<RemoteGatewayPairingTicket> => {
      seq += 1;
      const code =
        seq === 1
          ? "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-2222"
          : "ZZZZ-YYYY-XXXX-WWWW-VVVV-UUUU-3333";
      return {
        pairingId: `pair-${seq}`,
        code,
        uri: `braid://pair?v=1&url=http%3A%2F%2F100.88.12.34%3A7433&code=${code}&host=Workstation-QR`,
        qrSvg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29"><rect width="29" height="29" fill="#ffffff"/><path fill="#111827" d="M4 4h${seq}v1h-${seq}z"/></svg>`,
        expiresAt: Date.now() + 300_000,
      };
    });

  renderRemoteSection();

  const pairBtn = await screen.findByRole<HTMLButtonElement>("button", {
    name: "配对新设备（二维码）",
  });
  await waitFor(() => expect(pairBtn.disabled).toBe(false));
  fireEvent.click(pairBtn);

  const dialog = await screen.findByRole("dialog", {
    name: "扫描二维码配对新设备",
  });
  const qrImg = await within(dialog).findByRole<HTMLImageElement>("img", {
    name: "Braid 远控配对二维码",
  });
  expect(qrImg.src.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
  expect(decodeURIComponent(qrImg.src)).toContain('fill="#ffffff"');
  expect(
    within(dialog).getByText("AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-2222"),
  ).toBeTruthy();
  expect(within(dialog).getByText(/剩余有效期：/)).toBeTruthy();

  // Copy pairing code & URI
  fireEvent.click(within(dialog).getByRole("button", { name: "复制配对码" }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(
      "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-2222",
    ),
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "复制链接" }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining("braid://pair?v=1&url="),
    ),
  );

  // Refresh pairing code issues a new ticket and updates QR image
  fireEvent.click(within(dialog).getByRole("button", { name: "刷新配对码" }));
  await waitFor(() => expect(createPairingSpy).toHaveBeenCalledTimes(2));
  expect(
    await within(dialog).findByText("ZZZZ-YYYY-XXXX-WWWW-VVVV-UUUU-3333"),
  ).toBeTruthy();
});

test("lists paired devices with online/offline/revoked status and supports revoke & delete history workflows", async () => {
  const now = Date.now();
  let devices: RemoteGatewayDevice[] = [
    {
      id: "dev-1",
      name: "Pixel 9 Pro",
      platform: "android",
      appVersion: "0.4.0",
      createdAt: now - 86_400_000,
      lastSeenAt: now - 120_000,
      revokedAt: null,
      online: true,
    },
    {
      id: "dev-2",
      name: "iPad Pro",
      platform: "ios",
      appVersion: "0.4.1",
      createdAt: now - 172_800_000,
      lastSeenAt: now - 300_000,
      revokedAt: null,
      online: false,
    },
  ];

  vi.spyOn(api, "gatewayConfigGet").mockResolvedValue({
    enabled: true,
    bindMode: "tailscale",
    customBindIp: null,
    port: 7433,
    hostName: "Workstation",
    allowLan: false,
  });
  vi.spyOn(api, "gatewayStatus").mockImplementation(async () => ({
    running: true,
    enabled: true,
    bindMode: "tailscale",
    listenAddr: "100.88.12.34:7433",
    baseUrl: "http://100.88.12.34:7433",
    tailscaleIp: "100.88.12.34",
    fallbackToLoopback: false,
    fallbackReason: null,
    hostName: "Workstation",
    pairedDeviceCount: devices.filter((d) => d.revokedAt === null).length,
    activeWsConnections: devices.filter((d) => d.online).length,
  }));
  vi.spyOn(api, "gatewayDeviceList").mockImplementation(async () =>
    structuredClone(devices),
  );
  const revokeSpy = vi
    .spyOn(api, "gatewayDeviceRevoke")
    .mockImplementation(async (deviceId) => {
      if (deviceId) {
        devices = devices.map((d) =>
          d.id === deviceId
            ? { ...d, revokedAt: Date.now(), online: false }
            : d,
        );
        return 1;
      }
      const activeCount = devices.filter((d) => d.revokedAt === null).length;
      devices = devices.map((d) =>
        d.revokedAt === null
          ? { ...d, revokedAt: Date.now(), online: false }
          : d,
      );
      return activeCount;
    });
  const deleteSpy = vi
    .spyOn(api, "gatewayDeviceDelete")
    .mockImplementation(async (deviceId) => {
      if (deviceId) {
        const before = devices.length;
        devices = devices.filter((d) => d.id !== deviceId);
        return before - devices.length;
      }
      const before = devices.length;
      devices = devices.filter((d) => d.revokedAt === null);
      return before - devices.length;
    });

  renderRemoteSection();

  expect(await screen.findByText("Pixel 9 Pro")).toBeTruthy();
  expect(screen.getByText("iPad Pro")).toBeTruthy();
  expect(screen.getByText("在线")).toBeTruthy();
  expect(screen.getByText("离线")).toBeTruthy();

  // Revoke single device
  fireEvent.click(screen.getByRole("button", { name: "撤销设备 Pixel 9 Pro" }));
  const confirmOne = await screen.findByRole("dialog", {
    name: /撤销设备「Pixel 9 Pro」/,
  });
  await act(async () => {
    fireEvent.click(
      within(confirmOne).getByRole("button", { name: "确认撤销" }),
    );
  });
  await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith("dev-1"));
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "撤销设备 Pixel 9 Pro" }),
    ).toBeNull(),
  );
  expect(screen.getByText("已撤销")).toBeTruthy();

  // Delete single revoked historical record
  fireEvent.click(
    screen.getByRole("button", { name: "删除历史设备记录 Pixel 9 Pro" }),
  );
  await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith("dev-1"));
  await waitFor(() => expect(screen.queryByText("Pixel 9 Pro")).toBeNull());

  // Revoke remaining active device, then clear all revoked history
  fireEvent.click(screen.getByRole("button", { name: "撤销全部已配对设备" }));
  const confirmAll = await screen.findByRole("dialog", {
    name: "撤销全部已配对设备？",
  });
  await act(async () => {
    fireEvent.click(
      within(confirmAll).getByRole("button", { name: "确认全部撤销" }),
    );
  });
  await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith(null));
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "撤销全部已配对设备" }),
    ).toBeNull(),
  );

  fireEvent.click(
    screen.getByRole("button", { name: "清除全部已撤销的历史设备记录" }),
  );
  await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith(null));
  await waitFor(() => expect(screen.queryByText("iPad Pro")).toBeNull());
});

test("local MCP toggles independently, rotates and copies only executable arguments", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  const cliPath = "C:\\工作 目录\\Braid\\braid.exe";
  const off = { enabled: false, running: false, baseUrl: null, cliPath };
  const on = {
    ...off,
    enabled: true,
    running: true,
    baseUrl: "http://127.0.0.1:18220",
  };
  vi.spyOn(api, "gatewayLocalMcpStatus").mockResolvedValue(off);
  const toggleMcp = vi
    .spyOn(api, "gatewayLocalMcpSetEnabled")
    .mockImplementation(async (enabled) => (enabled ? on : off));
  const rotate = vi
    .spyOn(api, "gatewayLocalMcpRotateToken")
    .mockResolvedValue(on);
  const remote = vi.spyOn(api, "gatewayConfigSet");
  renderRemoteSection();
  const toggle = screen.getByRole<HTMLButtonElement>("switch", {
    name: "本机 MCP 与 CLI 编排",
  });
  await waitFor(() => expect(toggle.disabled).toBe(false));
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(toggle);
  expect(await screen.findByText(on.baseUrl)).toBeTruthy();
  expect(toggleMcp).toHaveBeenCalledWith(true);
  fireEvent.click(screen.getByRole("button", { name: "轮换本机令牌" }));
  await screen.findByText(/旧令牌已失效/);
  expect(rotate).toHaveBeenCalledOnce();
  for (const name of [
    "复制 Claude Code 命令",
    "复制 Codex 命令",
    "复制 Antigravity / 通用 JSON",
  ]) {
    fireEvent.click(screen.getByRole("button", { name }));
  }
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(3));
  expect(writeText.mock.calls[0][0]).toBe(
    `claude mcp add braid -- '${cliPath}' mcp`,
  );
  expect(writeText.mock.calls[1][0]).toBe(
    `codex mcp add braid -- '${cliPath}' mcp`,
  );
  expect(JSON.parse(writeText.mock.calls[2][0])).toEqual({
    mcpServers: { braid: { command: cliPath, args: ["mcp"] } },
  });
  for (const [text] of writeText.mock.calls) {
    expect(text).not.toMatch(/token|brd_local_|127\.0\.0\.1/i);
  }
  fireEvent.click(toggle);
  await waitFor(() => expect(screen.queryByText(on.baseUrl)).toBeNull());
  expect(toggleMcp).toHaveBeenLastCalledWith(false);
  expect(remote).not.toHaveBeenCalled();
});
