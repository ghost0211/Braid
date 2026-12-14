import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { createMockApi } from "../../lib/ipc/mock";
import { useCustomAcpStore } from "../../stores/custom-acp";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { NewTaskView } from "../composer/NewTaskView";
import { CustomAcpDialog, CustomAcpSection } from "./CustomAcpSection";
import { useProviderConfigsStore } from "./provider-meta";

let mock: ReturnType<typeof createMockApi>;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  mock = createMockApi();
  useCustomAcpStore.setState({ items: [], loading: false });
  useProvidersStore.setState({ providers: [] });
  useProvidersStore.getState().clearModelsCache();
  useSshHostsStore.setState({ hosts: [] });
  useProviderConfigsStore.getState().resetAll();
  vi.spyOn(api, "customAcpProviderList").mockImplementation(
    mock.customAcpProviderList,
  );
  vi.spyOn(api, "sshHostList").mockImplementation(mock.sshHostList);
  vi.spyOn(api, "sshHostSave").mockImplementation(mock.sshHostSave);
  vi.spyOn(api, "providerList").mockImplementation(mock.providerList);
  vi.spyOn(api, "providerConfigGet").mockImplementation(mock.providerConfigGet);
  vi.spyOn(api, "providerModels").mockImplementation(mock.providerModels);
  vi.spyOn(api, "providerCommands").mockImplementation(mock.providerCommands);
  vi.spyOn(api, "workspaceAddRemote").mockImplementation(
    mock.workspaceAddRemote,
  );
  vi.spyOn(api, "workspaceList").mockImplementation(mock.workspaceList);
  vi.spyOn(api, "workspaceGitBranches").mockImplementation(
    mock.workspaceGitBranches,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function openSection() {
  render(
    <TooltipProvider>
      <CustomAcpSection onProbe={async () => {}} probingIds={{}} />
    </TooltipProvider>,
  );
}

test("empty section validates the slug and command inline before calling save", async () => {
  const save = vi
    .spyOn(api, "customAcpProviderSave")
    .mockImplementation(mock.customAcpProviderSave);
  openSection();
  expect(await screen.findByText(/还没有自定义 Agent/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "添加自定义 Agent" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText("展示名称"), {
    target: { value: "Example Agent" },
  });
  expect(dialog.getByText("acp:example-agent")).toBeTruthy();
  fireEvent.change(dialog.getByLabelText(/标识 Slug/), {
    target: { value: "Bad:Slug" },
  });
  fireEvent.click(dialog.getByRole("button", { name: "保存" }));
  expect(dialog.getByText(/以小写字母或数字开头/)).toBeTruthy();
  expect(dialog.getByText("请填写单行可执行命令或路径。")).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
});

test("adds a ready Provider, edits its definition, and deletes it after confirmation", async () => {
  const save = vi
    .spyOn(api, "customAcpProviderSave")
    .mockImplementation(mock.customAcpProviderSave);
  const remove = vi
    .spyOn(api, "customAcpProviderDelete")
    .mockImplementation(mock.customAcpProviderDelete);
  openSection();
  await screen.findByText(/还没有自定义 Agent/);
  fireEvent.click(screen.getByRole("button", { name: "添加自定义 Agent" }));
  const add = within(screen.getByRole("dialog"));
  fireEvent.change(add.getByLabelText("展示名称"), {
    target: { value: "Example Agent" },
  });
  fireEvent.change(add.getByLabelText("可执行命令"), {
    target: { value: "example-cli" },
  });
  fireEvent.change(add.getByLabelText("启动参数"), {
    target: { value: "acp\n--stdio" },
  });
  fireEvent.click(add.getByRole("button", { name: "添加变量" }));
  fireEvent.change(add.getByLabelText("变量名 1"), {
    target: { value: "LANG" },
  });
  fireEvent.change(add.getByLabelText("变量值 1"), {
    target: { value: "zh_CN.UTF-8" },
  });
  fireEvent.change(add.getByLabelText("进程模式"), {
    target: { value: "perTask" },
  });
  fireEvent.click(add.getByRole("button", { name: "保存" }));
  const card = within(
    await screen.findByRole("article", { name: "Example Agent 配置卡片" }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(save).toHaveBeenCalledWith({
    id: "example-agent",
    displayName: "Example Agent",
    command: "example-cli",
    args: ["acp", "--stdio"],
    env: [{ key: "LANG", value: "zh_CN.UTF-8" }],
    enabled: true,
    processMode: "perTask",
  });
  expect(card.getByText("acp:example-agent")).toBeTruthy();
  expect(card.getByText("可用")).toBeTruthy();
  expect(card.getByText("example-cli acp --stdio")).toBeTruthy();

  fireEvent.click(card.getByRole("button", { name: "编辑 Example Agent" }));
  const edit = within(
    screen.getByRole("dialog", { name: "编辑自定义 ACP Agent" }),
  );
  expect(edit.getByLabelText<HTMLInputElement>(/标识 Slug/).readOnly).toBe(
    true,
  );
  expect(edit.getByLabelText<HTMLInputElement>("可执行命令").value).toBe(
    "example-cli",
  );
  fireEvent.change(edit.getByLabelText("展示名称"), {
    target: { value: "Renamed Agent" },
  });
  fireEvent.click(edit.getByRole("button", { name: "保存" }));
  const updated = within(
    await screen.findByRole("article", { name: "Renamed Agent 配置卡片" }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({
      id: "example-agent",
      displayName: "Renamed Agent",
    }),
  );

  fireEvent.click(updated.getByRole("button", { name: "删除 Renamed Agent" }));
  const confirm = within(
    screen.getByRole("dialog", { name: "删除自定义 Agent" }),
  );
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(confirm.getByRole("button", { name: "确认删除" }));
  await screen.findByText(/还没有自定义 Agent/);
  expect(remove).toHaveBeenCalledWith("example-agent");
  expect(screen.queryByText("acp:example-agent")).toBeNull();
  expect(
    useProvidersStore
      .getState()
      .providers.some(({ id }) => id === "acp:example-agent"),
  ).toBe(false);
});

test("WP-85: binds a custom ACP agent to an SSH host, previews ssh:<host>:acp:<slug>, shows host badge, and appears in remote NewTaskView", async () => {
  const save = vi
    .spyOn(api, "customAcpProviderSave")
    .mockImplementation(mock.customAcpProviderSave);
  const remove = vi
    .spyOn(api, "customAcpProviderDelete")
    .mockImplementation(mock.customAcpProviderDelete);
  const onProbe = vi.fn(async () => {});

  await useSshHostsStore.getState().save({
    id: "ubuntu-dev",
    name: "Ubuntu Dev",
    host: "ubuntu-dev.local",
    port: 22,
    user: "dev",
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: "/home/dev/work",
    agyCommand: null,
    codexCommand: null,
    opencodeCommand: null,
    piCommand: null,
    enabled: true,
  });
  await useProvidersStore.getState().load();

  render(
    <TooltipProvider>
      <CustomAcpSection onProbe={onProbe} probingIds={{}} />
    </TooltipProvider>,
  );

  await screen.findByText(/还没有自定义 Agent/);
  fireEvent.click(screen.getByRole("button", { name: "添加自定义 Agent" }));
  const dialog = within(screen.getByRole("dialog"));

  fireEvent.change(dialog.getByLabelText("展示名称"), {
    target: { value: "Hermes" },
  });
  expect(dialog.getByText("acp:hermes")).toBeTruthy();

  // Select remote SSH host and verify live ID preview updates immediately.
  fireEvent.change(dialog.getByLabelText("运行位置"), {
    target: { value: "ubuntu-dev" },
  });
  expect(dialog.getByText("ssh:ubuntu-dev:acp:hermes")).toBeTruthy();

  // Unsafe remote command is rejected inline before calling save.
  fireEvent.change(dialog.getByLabelText("可执行命令"), {
    target: { value: "hermes;rm -rf /" },
  });
  fireEvent.click(dialog.getByRole("button", { name: "保存" }));
  expect(dialog.getByText(/远端命令须为安全命令名/)).toBeTruthy();
  expect(save).not.toHaveBeenCalled();

  // Fix remote command and save.
  fireEvent.change(dialog.getByLabelText(/可执行命令/), {
    target: { value: "/home/dev/.local/bin/hermes" },
  });
  fireEvent.change(dialog.getByLabelText("启动参数"), {
    target: { value: "acp" },
  });
  fireEvent.click(dialog.getByRole("button", { name: "保存" }));

  const card = within(
    await screen.findByRole("article", { name: "Hermes 配置卡片" }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(save).toHaveBeenCalledWith({
    id: "hermes",
    displayName: "Hermes",
    command: "/home/dev/.local/bin/hermes",
    args: ["acp"],
    env: [],
    enabled: true,
    processMode: "shared",
    sshHostId: "ubuntu-dev",
  });

  // Card shows full registered remote ID, remote SSH host badge, and probes via the full ID.
  expect(card.getByText("ssh:ubuntu-dev:acp:hermes")).toBeTruthy();
  expect(card.getByText("SSH · Ubuntu Dev")).toBeTruthy();
  expect(card.getByText("可用")).toBeTruthy();

  fireEvent.click(card.getByRole("button", { name: "重新检测 Hermes" }));
  expect(onProbe).toHaveBeenCalledWith("ssh:ubuntu-dev:acp:hermes");

  // Remote workspace in NewTaskView automatically exposes both OpenCode · Ubuntu Dev and Hermes.
  const remoteWs = await api.workspaceAddRemote(
    "ubuntu-dev",
    "/home/dev/work/hermes-demo",
  );
  useWorkspacesStore.setState({
    workspaces: [remoteWs],
    activeWorkspaceId: remoteWs.id,
  });
  useUiStore.setState({ newTaskWorkspaceId: remoteWs.id });
  cleanup();

  render(
    <TooltipProvider>
      <NewTaskView />
    </TooltipProvider>,
  );

  const modelTrigger = await screen.findByRole("button", {
    name: "选择 Provider 与模型",
  });
  fireEvent.click(modelTrigger);
  const switchModelBtn = screen.queryByRole("button", {
    name: /切换模型/,
  });
  if (switchModelBtn) {
    fireEvent.click(switchModelBtn);
  }
  expect(
    await screen.findByRole("button", { name: "OpenCode · Ubuntu Dev" }),
  ).toBeTruthy();
  expect(await screen.findByRole("button", { name: "Hermes" })).toBeTruthy();

  // Cleanup & delete remote custom ACP card cleanly.
  cleanup();
  render(
    <TooltipProvider>
      <CustomAcpSection onProbe={onProbe} probingIds={{}} />
    </TooltipProvider>,
  );
  const reloadedCard = within(
    await screen.findByRole("article", { name: "Hermes 配置卡片" }),
  );
  fireEvent.click(reloadedCard.getByRole("button", { name: "删除 Hermes" }));
  const confirm = within(
    screen.getByRole("dialog", { name: "删除自定义 Agent" }),
  );
  expect(confirm.getByText(/ssh:ubuntu-dev:acp:hermes/)).toBeTruthy();
  fireEvent.click(confirm.getByRole("button", { name: "确认删除" }));
  await screen.findByText(/还没有自定义 Agent/);
  expect(remove).toHaveBeenCalledWith("hermes");
  expect(
    useProvidersStore
      .getState()
      .providers.some(({ id }) => id === "ssh:ubuntu-dev:acp:hermes"),
  ).toBe(false);
});

test("WP-104: preset chips prefill Kimi Code, MiniMax Code, and the ZCode/GLM bridge locally and over SSH", async () => {
  const save = vi
    .spyOn(api, "customAcpProviderSave")
    .mockImplementation(mock.customAcpProviderSave);

  await useSshHostsStore.getState().save({
    id: "preset-box",
    name: "Preset Box",
    host: "preset-box.local",
    port: 22,
    user: "dev",
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: "/home/dev",
    agyCommand: null,
    codexCommand: null,
    opencodeCommand: null,
    piCommand: null,
    enabled: true,
  });

  render(
    <TooltipProvider>
      <CustomAcpDialog defaultSshHostId="preset-box" onClose={() => {}} />
    </TooltipProvider>,
  );

  const remoteDialog = within(screen.getByRole("dialog"));
  const presets = remoteDialog.getByRole("group", { name: "一键模板" });
  expect(within(presets).getByText("ZCode / GLM 社区桥接")).toBeTruthy();

  // Kimi Code template fills the form and keeps the SSH host binding intact.
  fireEvent.click(
    within(presets).getByRole("button", { name: "使用 Kimi Code 模板预填" }),
  );
  expect(remoteDialog.getByLabelText<HTMLInputElement>("展示名称").value).toBe(
    "Kimi Code",
  );
  expect(remoteDialog.getByLabelText<HTMLInputElement>(/标识 Slug/).value).toBe(
    "kimi",
  );
  expect(
    remoteDialog.getByLabelText<HTMLInputElement>("可执行命令").value,
  ).toBe("kimi");
  expect(
    remoteDialog.getByLabelText<HTMLTextAreaElement>("启动参数").value,
  ).toBe("acp");
  expect(remoteDialog.getByText("ssh:preset-box:acp:kimi")).toBeTruthy();

  fireEvent.click(remoteDialog.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save).toHaveBeenLastCalledWith({
    id: "kimi",
    displayName: "Kimi Code",
    command: "kimi",
    args: ["acp"],
    env: [],
    enabled: true,
    processMode: "shared",
    sshHostId: "preset-box",
  });

  // Local MiniMax Code template.
  cleanup();
  render(
    <TooltipProvider>
      <CustomAcpDialog onClose={() => {}} />
    </TooltipProvider>,
  );
  const localDialog = within(screen.getByRole("dialog"));
  const localPresets = localDialog.getByRole("group", { name: "一键模板" });
  fireEvent.click(
    within(localPresets).getByRole("button", {
      name: "使用 MiniMax Code 模板预填",
    }),
  );
  expect(localDialog.getByLabelText<HTMLInputElement>("展示名称").value).toBe(
    "MiniMax Code",
  );
  expect(localDialog.getByLabelText<HTMLInputElement>("可执行命令").value).toBe(
    "mcode",
  );
  expect(localDialog.getByText("acp:minimax")).toBeTruthy();

  fireEvent.click(localDialog.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({
      id: "minimax",
      displayName: "MiniMax Code",
      command: "mcode",
      args: ["acp"],
    }),
  );
  expect(save.mock.calls[1]?.[0]).not.toHaveProperty("sshHostId");

  // Community GLM ACP bridge template prefills an empty arg list.
  cleanup();
  render(
    <TooltipProvider>
      <CustomAcpDialog onClose={() => {}} />
    </TooltipProvider>,
  );
  const zcodeDialog = within(screen.getByRole("dialog"));
  const zcodePresets = zcodeDialog.getByRole("group", { name: "一键模板" });
  fireEvent.click(
    within(zcodePresets).getByRole("button", {
      name: "使用 ZCode / GLM 社区桥接 模板预填",
    }),
  );
  expect(zcodeDialog.getByText("acp:zcode")).toBeTruthy();
  expect(zcodeDialog.getByLabelText<HTMLInputElement>("可执行命令").value).toBe(
    "zcode-acp",
  );
  expect(
    zcodeDialog.getByLabelText<HTMLTextAreaElement>("启动参数").value,
  ).toBe("");

  fireEvent.click(zcodeDialog.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({
      id: "zcode",
      command: "zcode-acp",
      args: [],
    }),
  );

  // Edit dialogs never overwrite an existing definition with a template.
  cleanup();
  render(
    <TooltipProvider>
      <CustomAcpDialog
        config={{
          id: "existing",
          displayName: "Existing Agent",
          command: "existing-cli",
          args: ["acp"],
          env: [],
          processMode: "shared",
          enabled: true,
        }}
        onClose={() => {}}
      />
    </TooltipProvider>,
  );
  expect(screen.queryByRole("group", { name: "一键模板" })).toBeNull();
});

test("WP-93: CustomAcpDialog pre-selects defaultSshHostId and notifies onSaved with the created agent", async () => {
  const save = vi
    .spyOn(api, "customAcpProviderSave")
    .mockImplementation(mock.customAcpProviderSave);
  const onSaved = vi.fn();
  const onClose = vi.fn();

  await useSshHostsStore.getState().save({
    id: "gpu-box",
    name: "GPU Box",
    host: "gpu-box.local",
    port: 22,
    user: "dev",
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: "/home/dev",
    agyCommand: null,
    codexCommand: null,
    opencodeCommand: null,
    piCommand: null,
    enabled: true,
  });

  render(
    <TooltipProvider>
      <CustomAcpDialog
        defaultSshHostId="gpu-box"
        onClose={onClose}
        onSaved={onSaved}
      />
    </TooltipProvider>,
  );

  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByLabelText<HTMLSelectElement>("运行位置").value).toBe(
    "gpu-box",
  );

  fireEvent.change(dialog.getByLabelText("展示名称"), {
    target: { value: "Remote Helper" },
  });
  expect(dialog.getByText("ssh:gpu-box:acp:remote-helper")).toBeTruthy();

  fireEvent.change(dialog.getByLabelText("可执行命令"), {
    target: { value: "/usr/local/bin/helper" },
  });
  fireEvent.click(dialog.getByRole("button", { name: "保存" }));

  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "remote-helper",
      sshHostId: "gpu-box",
      command: "/usr/local/bin/helper",
    }),
  );
  expect(onClose).toHaveBeenCalledTimes(1);
});
