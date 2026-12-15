import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { createSeedState } from "../../lib/ipc/mock/seed";
import { useUiStore } from "../../stores/ui";
import { resetPreviewMemory, setLinkOpenMode } from "../preview/url";
import { resetTerminalStore } from "../terminal/store";
import { GitHubPrPanel } from "./GitHubPrPanel";
import { ProjectScriptsBar } from "./ProjectScriptsBar";

vi.mock("../terminal/xterm", () => ({
  createXterm: () => ({
    dispose: vi.fn(),
    write: vi.fn(),
    element: document.createElement("div"),
  }),
}));

const seed = createSeedState();
function seeded(id: string) {
  const value = seed.tasks.find((t) => t.id === id);
  if (!value) throw new Error(id);
  return value;
}
const task = seeded("task-idle-unread");
const other = seeded("task-running");
const button = (name: string) => screen.findByRole("button", { name });
async function click(name: string) {
  fireEvent.click(await button(name));
}
function scripts() {
  return render(
    <TooltipProvider>
      <ProjectScriptsBar task={task} />
    </TooltipProvider>,
  );
}
function github(selected = task) {
  return render(
    <TooltipProvider>
      <GitHubPrPanel task={selected} />
    </TooltipProvider>,
  );
}
afterEach(() => {
  cleanup();
  resetPreviewMemory(true);
  localStorage.clear();
  resetTerminalStore();
  vi.restoreAllMocks();
  useUiStore.setState({ rightTab: "changes", rightPanelPayload: undefined });
});

test("no configuration hides actions and a parse error stays local", async () => {
  const config = vi
    .spyOn(api, "workspaceProjectConfig")
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce({ message: "invalid braid.json" });
  const first = scripts();
  await waitFor(() => expect(config).toHaveBeenCalled());
  expect(first.container.textContent).toBe("");
  first.unmount();
  scripts();
  expect((await screen.findByRole("alert")).textContent).toContain(
    "braid.json",
  );
});

test("setup cancellation runs nothing and confirmation pins the reviewed hash", async () => {
  const run = vi.spyOn(api, "workspaceRunScript");
  scripts();
  await click("Setup");
  expect(screen.getByRole("dialog").textContent).toContain(
    "pnpm install --frozen-lockfile",
  );
  await click("取消");
  expect(run).not.toHaveBeenCalled();
  await click("Setup");
  expect(run).not.toHaveBeenCalled();
  await click("运行 Setup");
  expect(run).toHaveBeenCalledWith(task.id, "setup", "a".repeat(64));
  expect(await screen.findByText("Packages installed")).toBeTruthy();
  expect(screen.getByText(/退出码 0 · 850/)).toBeTruthy();
});

test("dev opens a managed task terminal and preview uses the WP-101 payload", async () => {
  const open = vi.spyOn(api, "terminalOpen").mockResolvedValue("dev-1");
  const write = vi.spyOn(api, "terminalWrite").mockResolvedValue();
  scripts();
  await click("Dev");
  await waitFor(() =>
    expect(write).toHaveBeenCalledWith("dev-1", "pnpm dev\r"),
  );
  expect(open).toHaveBeenCalledWith(task.id, 80, 24, expect.any(Function));
  expect(useUiStore.getState().rightTab).toBe("terminal");
  await click("打开预览");
  expect(useUiStore.getState()).toMatchObject({
    rightTab: "preview",
    rightPanelPayload: { url: "http://localhost:5173/" },
  });

  const externalOpen = vi.spyOn(window, "open").mockReturnValue(null);
  useUiStore.setState({ rightTab: "changes", rightPanelPayload: undefined });
  setLinkOpenMode("system");
  await click("打开预览");
  expect(useUiStore.getState().rightTab).toBe("changes");
  expect(externalOpen).toHaveBeenCalledWith(
    "http://localhost:5173/",
    "_blank",
    "noopener,noreferrer",
  );
});

test("check failure sends the command, exit code and output only on request", async () => {
  const prompt = vi.spyOn(api, "taskPrompt").mockResolvedValue("turn");
  scripts();
  await click("Check");
  expect(await screen.findByText(/FAIL tests/)).toBeTruthy();
  expect(prompt).not.toHaveBeenCalled();
  await click("将检查失败输出发给 Agent 修复");
  expect(prompt).toHaveBeenCalledWith(task.id, [
    { text: { text: expect.stringContaining("received 401") } },
  ]);
  expect(JSON.stringify(prompt.mock.calls)).toContain("pnpm check");
});

test("fetches failed logs on demand and sends CI and review data separately", async () => {
  const prompt = vi.spyOn(api, "taskPrompt").mockResolvedValue("turn");
  const log = vi.spyOn(api, "taskGithubCheckLog");
  github();
  expect(await screen.findByText(/#42/)).toBeTruthy();
  fireEvent.click(screen.getByText(/CHANGES_REQUESTED/));
  expect(screen.getByText("Vitest · FAILURE")).toBeTruthy();
  expect(log).not.toHaveBeenCalled();
  await click("查看失败日志");
  expect(log).toHaveBeenCalledWith(
    task.id,
    expect.objectContaining({ repository: "demo/braid" }),
    "123",
  );
  expect(prompt).not.toHaveBeenCalled();
  await click("将 CI 失败日志发给 Agent 修复");
  expect(prompt).toHaveBeenCalledWith(task.id, [
    { text: { text: expect.stringContaining("Run 123") } },
  ]);
  await waitFor(() =>
    expect(
      screen.getByText("将评审意见发给 Agent 处理").hasAttribute("disabled"),
    ).toBe(false),
  );
  await click("将评审意见发给 Agent 处理");
  expect(prompt).toHaveBeenLastCalledWith(task.id, [
    { text: { text: expect.stringContaining("Handle expired sessions.") } },
  ]);
});

test("push requires a positive dialog action with the displayed origin and head", async () => {
  const push = vi
    .spyOn(api, "taskGitPush")
    .mockResolvedValue({ branch: "feature" });
  const status = await api.taskGithubStatus(task.id);
  github();
  await click("推送分支");
  const dialog = screen.getByRole("dialog");
  expect(dialog.textContent).toContain("origin · github.com/demo/braid");
  expect(dialog.textContent).toContain("ab12cd3 Update login flow");
  await click("取消");
  expect(push).not.toHaveBeenCalled();
  await click("推送分支");
  expect(push).not.toHaveBeenCalled();
  await click("确认推送");
  expect(push).toHaveBeenCalledExactlyOnceWith(task.id, status.target);
});

test("create PR never pushes and sends only confirmed fields", async () => {
  const create = vi
    .spyOn(api, "taskGithubCreatePr")
    .mockResolvedValue({ url: "https://github.com/demo/braid/pull/42" });
  const push = vi.spyOn(api, "taskGitPush");
  github(other);
  await click("创建 PR");
  await click("取消");
  expect(create).not.toHaveBeenCalled();
  await click("创建 PR");
  for (const [label, value] of [
    ["PR 标题", "中文 标题"],
    ["PR 正文", "details"],
    ["基线分支", "release"],
  ]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByRole("switch"));
  expect(create).not.toHaveBeenCalled();
  await click("确认创建 PR");
  expect(create).toHaveBeenCalledExactlyOnceWith(other.id, {
    target: expect.objectContaining({ branch: "feature/login" }),
    title: "中文 标题",
    body: "details",
    base: "release",
    draft: true,
  });
  expect(push).not.toHaveBeenCalled();
});

test.each(["missingCli", "signedOut", "notGitHub"] as const)(
  "degrades %s without write actions",
  async (availability) => {
    const status = await api.taskGithubStatus(task.id);
    vi.spyOn(api, "taskGithubStatus").mockResolvedValue({
      ...status,
      availability,
    });
    github();
    expect(await screen.findByText(/未安装|请先运行|未检测到/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "推送分支" })).toBeNull();
    expect(screen.queryByRole("button", { name: "创建 PR" })).toBeNull();
  },
);
