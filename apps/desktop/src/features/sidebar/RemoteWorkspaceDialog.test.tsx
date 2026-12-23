import type { SshHostConfig, Workspace } from "@braid/protocol-ts";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/ipc";
import { createMockApi } from "../../lib/ipc/mock";
import { useSettingsStore } from "../../stores/settings";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useWorkspacesStore } from "../../stores/workspaces";
import { RemoteWorkspaceDialog } from "./RemoteWorkspaceDialog";

const hostAlpha: SshHostConfig = {
  id: "host-alpha",
  name: "Dev GPU",
  host: "dev-gpu",
  port: 22,
  user: "dev",
  identityFile: null,
  extraSshArgs: [],
  defaultRemoteRoot: "/home/dev/projects",
  agyCommand: null,
  codexCommand: null,
  enabled: true,
};

const hostBeta: SshHostConfig = {
  ...hostAlpha,
  id: "host-beta",
  name: "Build Box",
  host: "build-box",
  defaultRemoteRoot: "/srv/repos",
};

beforeEach(async () => {
  localStorage.clear();
  await useSettingsStore.getState().save({ locale: "zh-CN" });
  useSshHostsStore.setState({
    hosts: [hostAlpha, hostBeta],
  });
  useWorkspacesStore.setState({ workspaces: [] });
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await useSettingsStore.getState().save({ locale: "zh-CN" });
  localStorage.clear();
});

describe("RemoteWorkspaceDialog remote directory creation (WP-81 Part B)", () => {
  test("validates invalid folder names, creates folder on Enter without submitting outer form, auto-enters new path and binds workspace", async () => {
    const createDirSpy = vi
      .spyOn(api, "sshCreateDir")
      .mockResolvedValue("/home/dev/projects/services/my-new-app");
    const listDirSpy = vi.spyOn(api, "sshListDir").mockResolvedValue([]);
    const addedWorkspace: Workspace = {
      id: "ws-remote-new",
      name: "my-new-app",
      path: "/home/dev/projects/services/my-new-app",
      isGit: false,
      defaultProvider: null,
      sshHostId: hostAlpha.id,
      pinned: false,
      archived: false,
      createdAt: 1000,
    };
    const addRemoteSpy = vi
      .spyOn(api, "workspaceAddRemote")
      .mockResolvedValue(addedWorkspace);
    const setOpen = vi.fn();

    render(<RemoteWorkspaceDialog open={true} setOpen={setOpen} />);

    const dialog = screen.getByRole("dialog", { name: "添加 SSH 远程项目" });
    const newDirToggle = within(dialog).getByRole("button", {
      name: "新建目录",
    });
    expect(newDirToggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(newDirToggle);
    expect(newDirToggle.getAttribute("aria-expanded")).toBe("true");

    const inlineBar = within(dialog).getByRole("region", {
      name: "新建远端目录",
    });
    expect(inlineBar.textContent).toContain("在 /home/dev/projects 下新建目录");
    const dirInput = within(inlineBar).getByRole("textbox", {
      name: "新目录名称",
    });
    expect(document.activeElement).toBe(dirInput);

    // Invalid inputs must be rejected client-side without calling IPC.
    for (const [badValue, expectedMsg] of [
      ["", "请输入要创建的目录名。"],
      ["/abs/path", "请填写相对目录名，不要以 / 开头。"],
      ["../escape", "目录名不能包含空段、. 或 ..。"],
      ["team/.ssh/keys", "不能创建或进入受保护目录（.ssh / .git）。"],
      ["repo/.GIT", "不能创建或进入受保护目录（.ssh / .git）。"],
      ["bad\\name", "目录名不能包含反斜杠或控制字符。"],
    ] as const) {
      fireEvent.change(dirInput, { target: { value: badValue } });
      fireEvent.click(within(inlineBar).getByRole("button", { name: "创建" }));
      expect(within(inlineBar).getByRole("alert").textContent).toContain(
        expectedMsg,
      );
    }
    expect(createDirSpy).not.toHaveBeenCalled();

    // Press Enter inside the inline input: must create directory ONLY, never submit outer form.
    fireEvent.change(dirInput, { target: { value: "services/my-new-app" } });
    fireEvent.keyDown(dirInput, { key: "Enter" });

    await waitFor(() =>
      expect(createDirSpy).toHaveBeenCalledWith(
        hostAlpha.id,
        "/home/dev/projects/services/my-new-app",
      ),
    );
    expect(addRemoteSpy).not.toHaveBeenCalled();
    expect(setOpen).not.toHaveBeenCalled();

    // After creation: path switches to canonical new directory, inline bar closes, empty directory list shows.
    await waitFor(() =>
      expect(
        (within(dialog).getByLabelText("远端目录") as HTMLInputElement).value,
      ).toBe("/home/dev/projects/services/my-new-app"),
    );
    expect(
      within(dialog).queryByRole("region", { name: "新建远端目录" }),
    ).toBeNull();
    expect(listDirSpy).toHaveBeenCalledWith(
      hostAlpha.id,
      "/home/dev/projects/services/my-new-app",
    );
    const listRegion = within(dialog).getByRole("region", {
      name: "远端目录列表",
    });
    expect(
      within(listRegion).getByRole("button", { name: "上级目录" }),
    ).toBeTruthy();
    expect(listRegion.textContent).toContain("此目录没有子目录。");

    // User can immediately click "添加项目" to bind the newly created directory.
    fireEvent.click(within(dialog).getByRole("button", { name: "添加项目" }));
    await waitFor(() =>
      expect(addRemoteSpy).toHaveBeenCalledWith(
        hostAlpha.id,
        "/home/dev/projects/services/my-new-app",
        undefined,
      ),
    );
    expect(setOpen).toHaveBeenCalledWith(false);
  });

  test("Escape collapses inline creation bar without closing the dialog, and backend errors preserve draft for retry", async () => {
    const createDirSpy = vi
      .spyOn(api, "sshCreateDir")
      .mockRejectedValueOnce(new Error("该远端目录已存在。"))
      .mockRejectedValueOnce(
        new Error("mkdir: cannot create directory: Permission denied"),
      );
    const setOpen = vi.fn();

    render(<RemoteWorkspaceDialog open={true} setOpen={setOpen} />);
    const dialog = screen.getByRole("dialog", { name: "添加 SSH 远程项目" });

    // Open inline bar and press Escape -> closes inline bar ONLY, dialog stays open.
    fireEvent.click(within(dialog).getByRole("button", { name: "新建目录" }));
    const inlineInput = within(dialog).getByRole("textbox", {
      name: "新目录名称",
    });
    fireEvent.keyDown(inlineInput, { key: "Escape" });
    expect(
      within(dialog).queryByRole("region", { name: "新建远端目录" }),
    ).toBeNull();
    expect(setOpen).not.toHaveBeenCalled();

    // Re-open and test backend errors keep inline bar and draft intact.
    fireEvent.click(within(dialog).getByRole("button", { name: "新建目录" }));
    const retryInput = within(dialog).getByRole("textbox", {
      name: "新目录名称",
    }) as HTMLInputElement;
    fireEvent.change(retryInput, { target: { value: "existing-app" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));

    await waitFor(() =>
      expect(within(dialog).getByRole("alert").textContent).toContain(
        "该远端目录已存在。",
      ),
    );
    expect(retryInput.value).toBe("existing-app");

    // Second failure (permission denied) shows inline error too.
    fireEvent.change(retryInput, { target: { value: "locked-app" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));
    await waitFor(() =>
      expect(within(dialog).getByRole("alert").textContent).toContain(
        "Permission denied",
      ),
    );
    expect(createDirSpy).toHaveBeenCalledTimes(2);

    // Switching SSH host collapses the inline bar and updates default path.
    fireEvent.change(within(dialog).getByRole("combobox"), {
      target: { value: hostBeta.id },
    });
    expect(
      within(dialog).queryByRole("region", { name: "新建远端目录" }),
    ).toBeNull();
    expect(
      (within(dialog).getByLabelText("远端目录") as HTMLInputElement).value,
    ).toBe("/srv/repos");
  });

  test("renders English labels and inline messages cleanly when locale is en", async () => {
    await useSettingsStore.getState().save({ locale: "en" });
    render(<RemoteWorkspaceDialog open={true} setOpen={vi.fn()} />);

    const dialog = screen.getByRole("dialog", {
      name: "Add SSH Remote Project",
    });
    const newFolderBtn = within(dialog).getByRole("button", {
      name: "New Folder",
    });
    fireEvent.click(newFolderBtn);

    const inlineBar = within(dialog).getByRole("region", {
      name: "Create remote directory",
    });
    expect(inlineBar.textContent).toContain(
      "Create folder in /home/dev/projects",
    );
    fireEvent.click(within(inlineBar).getByRole("button", { name: "Create" }));
    expect(within(inlineBar).getByRole("alert").textContent).toBe(
      "Enter a folder name to create.",
    );
  });

  test("mock API sshCreateDir updates in-memory directory tree for sshListDir and rejects invalid or duplicate paths", async () => {
    const mockApi = createMockApi({ speed: 1000 });
    await mockApi.sshHostSave(hostAlpha);

    const created = await mockApi.sshCreateDir(
      hostAlpha.id,
      "/home/dev/projects/wp81-demo/sub/",
    );
    expect(created).toBe("/home/dev/projects/wp81-demo/sub");

    const parentEntries = await mockApi.sshListDir(
      hostAlpha.id,
      "/home/dev/projects",
    );
    expect(
      parentEntries.some(
        (entry) => entry.path === "/home/dev/projects/wp81-demo" && entry.isDir,
      ),
    ).toBe(true);

    const leafEntries = await mockApi.sshListDir(hostAlpha.id, created);
    expect(leafEntries).toEqual([]);

    await expect(
      mockApi.sshCreateDir(hostAlpha.id, "/home/dev/projects/wp81-demo/sub"),
    ).rejects.toMatchObject({ message: expect.stringContaining("已存在") });
    await expect(
      mockApi.sshCreateDir(hostAlpha.id, "/home/dev/.ssh/new"),
    ).rejects.toMatchObject({
      message: expect.stringContaining(".ssh / .git"),
    });
    await expect(mockApi.sshCreateDir(hostAlpha.id, "/")).rejects.toMatchObject(
      { code: "invalid_path" },
    );

    const ws = await mockApi.workspaceAddRemote(hostAlpha.id, created);
    expect(ws.path).toBe(created);
  });

  test("supports multi-selecting multiple remote project directories in one batch", async () => {
    vi.spyOn(api, "sshListDir").mockResolvedValue([
      {
        name: "repo-alpha",
        path: "/home/dev/projects/repo-alpha",
        isDir: true,
      },
      { name: "repo-beta", path: "/home/dev/projects/repo-beta", isDir: true },
    ]);
    const addRemoteSpy = vi
      .spyOn(api, "workspaceAddRemote")
      .mockImplementation(async (hostId, path, name) => ({
        id: `ws-${path.split("/").pop()}`,
        name: name ?? path.split("/").pop() ?? path,
        path,
        sshHostId: hostId,
        isGit: true,
        defaultProvider: null,
        pinned: false,
        archived: false,
        createdAt: 1000,
      }));
    const setOpen = vi.fn();

    render(<RemoteWorkspaceDialog open setOpen={setOpen} />);

    fireEvent.click(screen.getByRole("button", { name: "浏览目录" }));
    const alphaBox = await screen.findByRole("checkbox", {
      name: "勾选目录 repo-alpha",
    });
    const betaBox = screen.getByRole("checkbox", {
      name: "勾选目录 repo-beta",
    });
    fireEvent.click(alphaBox);
    fireEvent.click(betaBox);

    expect(screen.getByTestId("ssh-selected-paths").textContent).toContain(
      "已选 2 个目录",
    );
    fireEvent.click(screen.getByRole("button", { name: "添加 2 个项目" }));

    await waitFor(() => {
      expect(addRemoteSpy).toHaveBeenCalledTimes(2);
      expect(setOpen).toHaveBeenCalledWith(false);
    });
    expect(addRemoteSpy).toHaveBeenNthCalledWith(
      1,
      hostAlpha.id,
      "/home/dev/projects/repo-alpha",
      undefined,
    );
    expect(addRemoteSpy).toHaveBeenNthCalledWith(
      2,
      hostAlpha.id,
      "/home/dev/projects/repo-beta",
      undefined,
    );
  });
});
