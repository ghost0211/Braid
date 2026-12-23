import { beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../lib/ipc";
import { useWorkspacesStore } from "../stores/workspaces";
import { addWorkspace } from "./actions";

describe("addWorkspace multi-directory selection", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  test("adds multiple deduplicated local workspace directories when user supplies multiple paths", async () => {
    const promptSpy = vi
      .spyOn(window, "prompt")
      .mockReturnValue("D:/proj/repo-one, D:/proj/repo-two\nD:/proj/repo-one");
    const addSpy = vi.spyOn(api, "workspaceAdd");

    await addWorkspace();

    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(addSpy).toHaveBeenCalledTimes(2);
    expect(addSpy).toHaveBeenNthCalledWith(1, "D:/proj/repo-one");
    expect(addSpy).toHaveBeenNthCalledWith(2, "D:/proj/repo-two");
    const paths = useWorkspacesStore.getState().workspaces.map((ws) => ws.path);
    expect(paths).toContain("D:/proj/repo-one");
    expect(paths).toContain("D:/proj/repo-two");
  });
});
