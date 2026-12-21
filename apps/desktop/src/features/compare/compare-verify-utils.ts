import type {
  CompareCandidateCheckStatus,
  CompareCandidateMetrics,
  ProviderConfig,
  ProviderInfo,
  SshHostConfig,
  Task,
  Workspace,
} from "@braid/protocol-ts";
import { isScratchWorkspace } from "../../stores/workspaces";
import { parseRemoteProviderId } from "../settings/provider-meta";

/** Supported sorting dimensions for the comparison verification matrix. */
export type CompareVerifySortKey =
  | "checkFirst"
  | "leastChanges"
  | "fastest"
  | "fewestTokens";

const CHECK_STATUS_RANK: Readonly<Record<CompareCandidateCheckStatus, number>> =
  {
    passed: 0,
    running: 1,
    notRun: 2,
    skipped: 3,
    unsupported: 4,
    failed: 5,
  };

/** Converts a zero-based candidate position into an anonymous blind-review letter (A, B, C, D…). */
export function blindSlotLetter(position: number): string {
  if (position >= 0 && position < 26) {
    return String.fromCharCode(65 + position);
  }
  return String(position + 1);
}

/** Resolves the candidate label to display, masking real Agent/Model identity in blind mode. */
export function getCandidateDisplayLabel(
  candidate: { label: string; position: number },
  blindMode: boolean,
  formatBlindLabel: (letter: string) => string,
): string {
  if (!blindMode) return candidate.label;
  return formatBlindLabel(blindSlotLetter(candidate.position));
}

function testPassRatio(candidate: CompareCandidateMetrics): number {
  if (
    candidate.testsPassed == null ||
    candidate.testsTotal == null ||
    candidate.testsTotal <= 0
  ) {
    return -1;
  }
  return candidate.testsPassed / candidate.testsTotal;
}

function nullableNumberAsc(
  left: number | null | undefined,
  right: number | null | undefined,
): number {
  const a = left == null ? Number.POSITIVE_INFINITY : left;
  const b = right == null ? Number.POSITIVE_INFINITY : right;
  return a - b;
}

/** Returns a new candidate array sorted by the requested engineering decision dimension. */
export function sortCompareCandidates(
  candidates: readonly CompareCandidateMetrics[],
  sortBy: CompareVerifySortKey,
): CompareCandidateMetrics[] {
  return [...candidates].sort((left, right) => {
    if (sortBy === "checkFirst") {
      const rankDiff =
        CHECK_STATUS_RANK[left.checkStatus] -
        CHECK_STATUS_RANK[right.checkStatus];
      if (rankDiff !== 0) return rankDiff;

      const lintDiff = nullableNumberAsc(left.lintWarnings, right.lintWarnings);
      if (lintDiff !== 0) return lintDiff;

      const ratioDiff = testPassRatio(right) - testPassRatio(left);
      if (ratioDiff !== 0) return ratioDiff;

      const churnDiff =
        left.additions + left.deletions - (right.additions + right.deletions);
      if (churnDiff !== 0) return churnDiff;

      const durDiff = nullableNumberAsc(left.durationMs, right.durationMs);
      if (durDiff !== 0) return durDiff;
      return left.position - right.position;
    }

    if (sortBy === "leastChanges") {
      const churnDiff =
        left.additions + left.deletions - (right.additions + right.deletions);
      if (churnDiff !== 0) return churnDiff;
      const filesDiff = left.filesChanged - right.filesChanged;
      if (filesDiff !== 0) return filesDiff;
      return left.position - right.position;
    }

    if (sortBy === "fastest") {
      const durDiff = nullableNumberAsc(left.durationMs, right.durationMs);
      if (durDiff !== 0) return durDiff;
      const checkDurDiff = nullableNumberAsc(
        left.checkDurationMs,
        right.checkDurationMs,
      );
      if (checkDurDiff !== 0) return checkDurDiff;
      return left.position - right.position;
    }

    // fewestTokens
    const tokenDiff = left.totalTokens - right.totalTokens;
    if (tokenDiff !== 0) return tokenDiff;
    return left.position - right.position;
  });
}

/** Formats milliseconds into a compact human-readable duration string. */
export function formatVerifyDuration(ms: number | null | undefined): string {
  if (ms == null || Number.isNaN(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds >= 10 ? Math.round(seconds) : (Math.round(seconds * 10) / 10).toFixed(1)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return rem > 0 ? `${minutes}m ${rem}s` : `${minutes}m`;
}

/** Formats token counts compactly for matrix cells. */
export function formatVerifyTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "—";
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(2)}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}k`;
  }
  return String(Math.round(tokens));
}

/** Returns only failed, unarchived candidates eligible for repair follow-up prompts. */
export function getRepairableFailedCandidates(
  candidates: readonly CompareCandidateMetrics[],
  tasksById: ReadonlyMap<string, Task>,
): CompareCandidateMetrics[] {
  return candidates.filter((candidate) => {
    if (candidate.checkStatus !== "failed") return false;
    const task = tasksById.get(candidate.taskId);
    return Boolean(task && !task.archived);
  });
}

export interface FailureRepairPromptLabels {
  intro: string;
  commandLabel: string;
  exitCodeLabel: string;
  summaryLabel: string;
  logLabel: string;
  footer: string;
}

/** Builds a structured repair prompt containing only this candidate's own check failure details. */
export function buildFailureRepairPrompt(
  candidate: CompareCandidateMetrics,
  labels: FailureRepairPromptLabels,
): string {
  const lines: string[] = [labels.intro, ""];
  if (candidate.checkCommand) {
    lines.push(`- ${labels.commandLabel}: \`${candidate.checkCommand}\``);
  }
  if (candidate.checkExitCode != null) {
    lines.push(`- ${labels.exitCodeLabel}: ${candidate.checkExitCode}`);
  }
  if (candidate.checkSummary) {
    lines.push(`- ${labels.summaryLabel}: ${candidate.checkSummary}`);
  }
  if (candidate.checkLogTail?.trim()) {
    lines.push(
      "",
      `${labels.logLabel}:`,
      "```text",
      candidate.checkLogTail.trim(),
      "```",
    );
  }
  lines.push("", labels.footer);
  return lines.join("\n");
}

function isCodexProvider(id: string): boolean {
  return id === "codex" || id.endsWith(":codex");
}

/**
 * Lists enabled, ready providers on the same host as `task` for launching independent review.
 * When `blindMode` is enabled, sorting intentionally ignores `task.provider` so the dropdown order
 * never leaks the candidate's hidden identity.
 */
export function getSameHostReviewerProviders(
  task: Task,
  workspace: Workspace | undefined,
  providers: readonly ProviderInfo[],
  configs: Readonly<Record<string, ProviderConfig>>,
  hosts: readonly SshHostConfig[],
  blindMode: boolean,
): ProviderInfo[] {
  if (isScratchWorkspace(task.workspaceId)) return [];
  const sourceHost =
    workspace?.sshHostId ??
    parseRemoteProviderId(task.provider)?.hostId ??
    null;
  const enabledHosts = new Set(
    hosts.filter((host) => host.enabled).map((host) => host.id),
  );

  const ready = providers.filter((provider) => {
    if (provider.status !== "ready") return false;
    if (configs[provider.id]?.enabled === false) return false;
    const remote = parseRemoteProviderId(provider.id);
    if (sourceHost) {
      return remote?.hostId === sourceHost && enabledHosts.has(sourceHost);
    }
    return remote === null;
  });

  return [...ready].sort((a, b) => {
    const aCodex = isCodexProvider(a.id) ? 0 : 1;
    const bCodex = isCodexProvider(b.id) ? 0 : 1;
    if (aCodex !== bCodex) return aCodex - bCodex;

    const aMock = a.id === "mock" ? 1 : 0;
    const bMock = b.id === "mock" ? 1 : 0;
    if (aMock !== bMock) return aMock - bMock;

    if (!blindMode) {
      const aSame = a.id === task.provider ? 1 : 0;
      const bSame = b.id === task.provider ? 1 : 0;
      if (aSame !== bSame) return aSame - bSame;
    }

    return a.displayName.localeCompare(b.displayName);
  });
}
