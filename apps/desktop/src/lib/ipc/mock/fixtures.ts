import type {
  ContentBlock,
  FileDiff,
  FileDiffSummary,
  PermissionOption,
  TaskEvent,
} from "@braid/protocol-ts";
import type { BraidError } from "../types";

/** Default scenario rotation order shared with Rust `braid-provider-mock`. */
export const ROTATION_SCENARIOS = [
  "basic-chat",
  "tool-heavy",
  "permission",
  "markdown-showcase",
  "cjk-paths",
] as const;

/** Guard restricting a fixture step to a specific permission outcome. */
export interface StepCondition {
  requestId: string;
  optionId: string;
}

/** One parsed step from `fixtures/sessions/*.jsonl`. */
export type FixtureStep =
  | {
      kind: "event";
      delayMs: number;
      when?: StepCondition;
      event: TaskEvent;
    }
  | {
      kind: "awaitPermission";
      requestId: string;
      when?: StepCondition;
    }
  | {
      kind: "awaitCancelPoint";
      when?: StepCondition;
    }
  | {
      kind: "exit";
      delayMs: number;
      when?: StepCondition;
      exitCode: number;
    };

/** Parsed diff fixture from `fixtures/diffs/*.json`. */
export interface DiffFixture {
  scenario: string;
  summaries: FileDiffSummary[];
  files: Record<string, FileDiff>;
}

const rawSessionLoaders = import.meta.glob<string>(
  "../../../../../../fixtures/sessions/*.jsonl",
  {
    query: "?raw",
    import: "default",
  },
);

const rawDiffModules = import.meta.glob<string>(
  "../../../../../../fixtures/diffs/*.json",
  {
    query: "?raw",
    import: "default",
    eager: true,
  },
);

function extractBasename(globPath: string, suffix: string): string {
  const normalized = globPath.replace(/\\/g, "/");
  const name = normalized.slice(normalized.lastIndexOf("/") + 1);
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
}

const sessionLoadersByName = new Map<string, () => Promise<string>>();
for (const [path, loader] of Object.entries(rawSessionLoaders)) {
  sessionLoadersByName.set(extractBasename(path, ".jsonl"), loader);
}

const diffFixturesByName = new Map<string, DiffFixture>();
for (const [path, raw] of Object.entries(rawDiffModules)) {
  const parsed = JSON.parse(raw) as DiffFixture;
  diffFixturesByName.set(extractBasename(path, ".json"), parsed);
}

const parsedScenarioCache = new Map<string, FixtureStep[]>();

function makeError(code: string, message: string): BraidError {
  return { code, message };
}

function parseCondition(raw: unknown): StepCondition | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (
    typeof raw !== "object" ||
    typeof (raw as Record<string, unknown>).requestId !== "string" ||
    typeof (raw as Record<string, unknown>).optionId !== "string"
  ) {
    throw makeError("internal", "Invalid 'when' condition in fixture line");
  }
  const obj = raw as Record<string, unknown>;
  return {
    requestId: obj.requestId as string,
    optionId: obj.optionId as string,
  };
}

/** Parses one non-empty JSONL line into a typed {@link FixtureStep}. */
export function parseFixtureLine(line: string): FixtureStep {
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw makeError("internal", "Fixture line must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  const when = parseCondition(obj.when);

  if ("event" in obj && obj.event !== undefined) {
    const delayMs = typeof obj.delayMs === "number" ? obj.delayMs : 0;
    return {
      kind: "event",
      delayMs,
      when,
      event: obj.event as TaskEvent,
    };
  }

  if (typeof obj.await === "string") {
    if (obj.await === "permission") {
      if (typeof obj.requestId !== "string" || obj.requestId.length === 0) {
        throw makeError(
          "internal",
          "Await permission step requires a non-empty requestId",
        );
      }
      return {
        kind: "awaitPermission",
        requestId: obj.requestId,
        when,
      };
    }
    if (obj.await === "cancel-point") {
      return {
        kind: "awaitCancelPoint",
        when,
      };
    }
    throw makeError("internal", `Unsupported await directive '${obj.await}'`);
  }

  if (typeof obj.exit === "number") {
    const delayMs = typeof obj.delayMs === "number" ? obj.delayMs : 0;
    return {
      kind: "exit",
      delayMs,
      when,
      exitCode: obj.exit,
    };
  }

  throw makeError(
    "internal",
    "Fixture line must specify 'event', 'await', or 'exit'",
  );
}

/** Parses an entire JSONL fixture file, skipping blank lines. */
export function parseFixtureJsonl(raw: string): FixtureStep[] {
  const steps: FixtureStep[] = [];
  const lines = raw.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (trimmed.length === 0) {
      continue;
    }
    try {
      steps.push(parseFixtureLine(trimmed));
    } catch (error) {
      const detail =
        error && typeof error === "object" && "message" in error
          ? String((error as { message: unknown }).message)
          : String(error);
      throw makeError(
        "internal",
        `Failed to parse fixture line ${index + 1}: ${detail}`,
      );
    }
  }
  return steps;
}

/** Returns all session fixture scenario names discovered from `fixtures/sessions/`. */
export function listAvailableScenarios(): string[] {
  return [...sessionLoadersByName.keys()].sort();
}

/** Loads and caches the parsed steps for a named scenario from `fixtures/sessions/`. */
export async function loadScenarioSteps(
  scenario: string,
): Promise<FixtureStep[]> {
  const cached = parsedScenarioCache.get(scenario);
  if (cached) {
    return cached;
  }
  const loader = sessionLoadersByName.get(scenario);
  if (!loader) {
    throw makeError("not_found", `Mock scenario '${scenario}' not found`);
  }
  const raw = await loader();
  const steps = parseFixtureJsonl(raw);
  parsedScenarioCache.set(scenario, steps);
  return steps;
}

/** Returns a deep-cloned diff fixture by scenario name when available. */
export function getDiffFixture(scenario: string): DiffFixture | null {
  const found = diffFixturesByName.get(scenario);
  if (!found) {
    return null;
  }
  return structuredClone(found);
}

/** Returns all loaded diff fixtures. */
export function listDiffFixtures(): DiffFixture[] {
  return [...diffFixturesByName.values()].map((item) => structuredClone(item));
}

/** Resolves `/mock <scenario>` or advances the default scenario rotation. */
export function resolveScenarioName(
  content: ContentBlock[],
  rotationIndex: number,
): { scenario: string; nextRotationIndex: number } {
  const firstText = content.find((block) => "text" in block);
  if (firstText && "text" in firstText) {
    const trimmed = firstText.text.text.trim();
    if (trimmed === "/mock" || /^\/mock\s/.test(trimmed)) {
      const rest = trimmed.slice("/mock".length).trim();
      const rawToken = rest.split(/\s+/)[0] ?? "";
      const token = rawToken.endsWith(".jsonl")
        ? rawToken.slice(0, -".jsonl".length)
        : rawToken;
      if (
        token.length === 0 ||
        token.includes("/") ||
        token.includes("\\") ||
        token.includes("..") ||
        token.includes("\0")
      ) {
        throw makeError(
          "invalid_path",
          `Invalid mock scenario name: '${token}'`,
        );
      }
      return { scenario: token, nextRotationIndex: rotationIndex };
    }
  }

  const scenario =
    ROTATION_SCENARIOS[rotationIndex % ROTATION_SCENARIOS.length];
  return { scenario, nextRotationIndex: rotationIndex + 1 };
}

/** Evaluates a step's optional `when` condition against recorded permission choices. */
export function conditionMatches(
  condition: StepCondition | undefined,
  decisions: Map<string, string>,
  requestOptions: Map<string, PermissionOption[]>,
): boolean {
  if (!condition) {
    return true;
  }
  const chosenId = decisions.get(condition.requestId);
  if (chosenId === undefined) {
    return false;
  }
  if (chosenId === condition.optionId) {
    return true;
  }

  const options = requestOptions.get(condition.requestId);
  const chosenOption = options?.find((opt) => opt.id === chosenId);
  if (!chosenOption) {
    return false;
  }
  if (condition.optionId === "allow") {
    return (
      chosenOption.kind === "allowOnce" || chosenOption.kind === "allowAlways"
    );
  }
  if (condition.optionId === "deny") {
    return (
      chosenOption.kind === "rejectOnce" || chosenOption.kind === "rejectAlways"
    );
  }
  return false;
}
