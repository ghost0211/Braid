import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import type { TranscriptToolItem } from "../../stores/transcript";
import { SubagentCard } from "./SubagentCard";

function makeSubagent(
  overrides: Partial<TranscriptToolItem> = {},
): TranscriptToolItem {
  return {
    id: "tool:turn-1:sub-1",
    seq: 10,
    ts: Date.now() - 5_000,
    turnId: "turn-1",
    kind: "tool",
    itemId: "sub-1",
    toolKind: "subagent",
    title: "Explore: Audit auth middleware",
    input: {
      subagent_type: "Explore",
      model: "haiku",
      prompt: "Check JWT expiry checks across src/auth",
    },
    locations: [],
    status: "inProgress",
    output: null,
    parentItemId: null,
    children: [
      {
        id: "tool:turn-1:child-1",
        seq: 11,
        ts: Date.now() - 3_000,
        turnId: "turn-1",
        kind: "tool",
        itemId: "child-1",
        toolKind: "search",
        title: "Grep: verify_jwt",
        input: { pattern: "verify_jwt" },
        locations: [],
        status: "completed",
        output: { text: { text: "src/auth.rs:42: fn verify_jwt()" } },
        parentItemId: "sub-1",
        children: [],
      },
      {
        id: "tool:turn-1:child-2",
        seq: 12,
        ts: Date.now() - 1_000,
        turnId: "turn-1",
        kind: "tool",
        itemId: "child-2",
        toolKind: "read",
        title: "Read: src/auth.rs",
        input: { file_path: "src/auth.rs" },
        locations: [{ path: "/repo/src/auth.rs", line: 1 }],
        status: "inProgress",
        output: null,
        parentItemId: "sub-1",
        children: [],
      },
    ],
    ...overrides,
  };
}

describe("SubagentCard", () => {
  test("shows live child preview while collapsed and expands to prompt, nested steps, and result", async () => {
    const openFiles = vi.fn();
    const openExternal = vi.fn();
    const item = makeSubagent({
      output: {
        text: { text: "Found 1 missing expiry check in `src/auth.rs`." },
      },
    });

    render(
      <SubagentCard
        item={item}
        cwd="/repo"
        openFiles={openFiles}
        openExternal={openExternal}
      />,
    );

    expect(screen.getByText("Explore: Audit auth middleware")).toBeTruthy();
    expect(screen.getByText("haiku")).toBeTruthy();
    // Collapsed active card previews latest running child step.
    expect(screen.getByText("src/auth.rs")).toBeTruthy();

    // Expand card to inspect assigned prompt, nested child steps, and result.
    fireEvent.click(
      screen.getByRole("button", { name: /展开子代理详情|Expand subagent/i }),
    );
    expect(
      screen.getByText("Check JWT expiry checks across src/auth"),
    ).toBeTruthy();
    expect(screen.getByText("Grep: verify_jwt")).toBeTruthy();
    expect(
      await screen.findByText(/Found 1 missing expiry check/),
    ).toBeTruthy();

    // Clicking nested child file location opens in workspace Files panel.
    fireEvent.click(screen.getByRole("button", { name: "src/auth.rs" }));
    expect(openFiles).toHaveBeenCalledWith("/repo/src/auth.rs");
  });
});
