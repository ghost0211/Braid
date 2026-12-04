import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { demoTasks } from "../../app/dev-fixtures";
import { TooltipProvider } from "../../components/ui";
import { useTasksStore } from "../../stores/tasks";
import { TaskRow } from "./TaskRow";

afterEach(() => {
  cleanup();
  useTasksStore.setState(useTasksStore.getInitialState());
});

test("renders selection, task state, provider and diff stats", () => {
  const onSelect = vi.fn();
  const task = demoTasks[0];
  render(
    <TooltipProvider>
      <TaskRow task={task} selected onSelect={onSelect} />
    </TooltipProvider>,
  );
  const button = screen.getByRole("button", { name: task.title });
  expect(button.getAttribute("aria-current")).toBe("true");
  expect(within(button).getByRole("img", { name: "运行中" })).toBeTruthy();
  expect(within(button).getByRole("img", { name: "agy" })).toBeTruthy();
  expect(within(button).getByText("+128")).toBeTruthy();
  expect(within(button).getByText("−41")).toBeTruthy();
  fireEvent.click(button);
  expect(onSelect).toHaveBeenCalledOnce();
});

test("requires confirmation before deleting from the context menu", async () => {
  const task = demoTasks[0];
  useTasksStore.setState({ tasks: [task], demo: true });
  render(
    <TooltipProvider>
      <TaskRow task={task} selected={false} onSelect={() => undefined} />
    </TooltipProvider>,
  );
  fireEvent.contextMenu(screen.getByRole("button", { name: task.title }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
  const dialog = await screen.findByRole("dialog", { name: "删除任务" });
  expect(useTasksStore.getState().tasks).toHaveLength(1);
  fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
  await screen.findByRole("button", { name: task.title });
  await vi.waitFor(() =>
    expect(useTasksStore.getState().tasks).toHaveLength(0),
  );
});
