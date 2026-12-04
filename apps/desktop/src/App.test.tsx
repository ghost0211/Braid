import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { App } from "./App";

afterEach(cleanup);

test("renders the scaffold through the browser mock", () => {
  render(<App />);

  expect(screen.getByRole("main").dataset.ipc).toBe("mock");
  expect(
    screen.getAllByRole("listitem").map((item) => item.textContent),
  ).toEqual([
    "Sidebar",
    "ConversationView",
    "ConversationHeader",
    "Composer",
    "NewTaskView",
    "ApprovalCard",
    "ApprovalBadge",
    "ApprovalInbox",
    "ChangesPanel",
    "FilesPanel",
    "InfoPanel",
    "ReviewView",
    "PlanPanel",
    "BoardView",
    "SettingsView",
    "OnboardingView",
    "CommandPalette",
    "TerminalPanel",
    "ArtifactsPanel",
  ]);
});
