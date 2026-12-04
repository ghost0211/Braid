import {
  ApprovalBadge,
  ApprovalCard,
  ApprovalInbox,
} from "./features/approvals";
import { ArtifactsPanel } from "./features/artifacts";
import { BoardView } from "./features/board";
import {
  ChangesPanel,
  FilesPanel,
  InfoPanel,
  ReviewView,
} from "./features/changes";
import { Composer, NewTaskView } from "./features/composer";
import { ConversationHeader, ConversationView } from "./features/conversation";
import { OnboardingView } from "./features/onboarding";
import { CommandPalette } from "./features/palette";
import { PlanPanel } from "./features/plan";
import { SettingsView } from "./features/settings";
import { Sidebar } from "./features/sidebar";
import { TerminalPanel } from "./features/terminal";
import { isMockApi } from "./lib/ipc";

export function App() {
  return (
    <main data-ipc={isMockApi ? "mock" : "tauri"}>
      <h1>Braid</h1>
      <ul>
        <Sidebar />
        <ConversationView />
        <ConversationHeader />
        <Composer />
        <NewTaskView />
        <ApprovalCard />
        <ApprovalBadge />
        <ApprovalInbox />
        <ChangesPanel />
        <FilesPanel />
        <InfoPanel />
        <ReviewView />
        <PlanPanel />
        <BoardView />
        <SettingsView />
        <OnboardingView />
        <CommandPalette />
        <TerminalPanel />
        <ArtifactsPanel />
      </ul>
    </main>
  );
}
