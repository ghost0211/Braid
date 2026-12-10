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
import { CustomAcpSection } from "./CustomAcpSection";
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
  useProviderConfigsStore.getState().resetAll();
  vi.spyOn(api, "customAcpProviderList").mockImplementation(
    mock.customAcpProviderList,
  );
  vi.spyOn(api, "providerList").mockImplementation(mock.providerList);
  vi.spyOn(api, "providerConfigGet").mockImplementation(mock.providerConfigGet);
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
