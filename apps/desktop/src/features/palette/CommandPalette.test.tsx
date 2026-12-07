import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "../../lib/ipc";
import { useUiStore } from "../../stores/ui";
import { CommandPalette } from "./CommandPalette";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useUiStore.setState(useUiStore.getInitialState());
});

test("selecting a message result retains its task ID and sequence", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const search = vi.spyOn(api, "taskSearch").mockResolvedValue([
    {
      taskId: "indexed-chat",
      taskTitle: "搜索历史测试",
      seq: 57,
      snippet: "复核部署输出",
    },
  ]);
  useUiStore.getState().setPaletteOpen(true);
  render(<CommandPalette />);

  fireEvent.change(screen.getByPlaceholderText("搜索任务或执行命令"), {
    target: { value: "#部署" },
  });
  fireEvent.click(await screen.findByText("复核部署输出"));
  await waitFor(() =>
    expect(useUiStore.getState().pendingScrollTarget).toMatchObject({
      taskId: "indexed-chat",
      seq: 57,
    }),
  );
  expect(search).toHaveBeenCalledWith("部署");
  expect(useUiStore.getState().selectedTaskId).toBe("indexed-chat");
  expect(useUiStore.getState().paletteOpen).toBe(false);
});
