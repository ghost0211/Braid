import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { StatusIcon, taskStatusLabels } from "./status";

afterEach(cleanup);

test("represents every protocol state with a named glyph", () => {
  for (const [status, label] of Object.entries(taskStatusLabels)) {
    const { unmount } = render(
      <StatusIcon status={status as keyof typeof taskStatusLabels} />,
    );
    expect(screen.getByRole("img", { name: label }).dataset.status).toBe(
      status,
    );
    unmount();
  }
});

test("marks an idle completion as unread and keeps active states visible", () => {
  const { rerender } = render(<StatusIcon status="idle" unread />);
  expect(screen.getByRole("img", { name: "未读完成" }).dataset.status).toBe(
    "unread",
  );
  rerender(<StatusIcon status="running" unread />);
  expect(screen.getByRole("img", { name: "运行中" }).dataset.status).toBe(
    "running",
  );
});
