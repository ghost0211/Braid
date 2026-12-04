import type { ProviderInfo, Settings, Workspace } from "@braid/protocol-ts";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useWorkspacesStore } from "../../stores/workspaces";

/** Optional state snapshot for evaluating onboarding eligibility in tests or bootstrap. */
export interface OnboardingCheckInput {
  settings?: Pick<Settings, "onboarded">;
  workspaces?: readonly Workspace[];
  providers?: readonly ProviderInfo[];
}

/**
 * Determines whether Braid should show the onboarding flow on startup.
 * Returns true when onboarding is incomplete, no workspace is configured,
 * or loaded providers contain no ready adapter.
 */
export function shouldShowOnboarding(input?: OnboardingCheckInput): boolean {
  const settings = input?.settings ?? useSettingsStore.getState().settings;
  const workspaces =
    input?.workspaces ?? useWorkspacesStore.getState().workspaces;
  const providers = input?.providers ?? useProvidersStore.getState().providers;

  if (!settings.onboarded) return true;
  if (workspaces.length === 0) return true;
  if (
    providers.length > 0 &&
    !providers.some((provider) => provider.status === "ready")
  ) {
    return true;
  }
  return false;
}
