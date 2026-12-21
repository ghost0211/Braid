import { afterEach, describe, expect, test } from "vitest";
import type { ArtifactItem } from "./artifacts";
import { collectArtifacts, extractPathsFromMarkdown } from "./artifacts";
import {
  addPlanAnnotation,
  buildApprovePlanPrompt,
  classifyPlanArtifact,
  clearPlanAnnotations,
  extractPlanSections,
  findWalkthroughScreenshots,
  formatPlanAnnotationsPrompt,
  getPlanAnnotations,
  getPlanVersions,
  MAX_PLAN_VERSIONS,
  parseTaskChecklist,
  partitionPlanArtifacts,
  recordPlanSnapshot,
  removePlanAnnotation,
  resetPlanArtifactState,
  updatePlanAnnotation,
} from "./plan-artifacts";
import { computePlanDiff } from "./plan-diff";

function makeArtifact(overrides: Partial<ArtifactItem>): ArtifactItem {
  const path = overrides.path ?? "docs/note.md";
  const slash = path.lastIndexOf("/");
  return {
    id: overrides.id ?? path,
    kind: overrides.kind ?? "markdown",
    path,
    name: overrides.name ?? (slash >= 0 ? path.slice(slash + 1) : path),
    directory: overrides.directory ?? (slash >= 0 ? path.slice(0, slash) : ""),
    source: overrides.source ?? "message",
    sources: overrides.sources ?? ["message"],
    lastSeq: overrides.lastSeq ?? 1,
    lastTs: overrides.lastTs ?? 1000,
    ...overrides,
  };
}

afterEach(() => {
  resetPlanArtifactState(true);
  localStorage.clear();
});

describe("WP-111 plan artifact classification and partitioning", () => {
  test("classifies plan, tasks, and walkthrough artifacts across brain, Claude, Windows, and POSIX paths", () => {
    expect(classifyPlanArtifact("implementation_plan.md")).toBe("plan");
    expect(classifyPlanArtifact("PLAN.MD")).toBe("plan");
    expect(
      classifyPlanArtifact(
        "/home/dev/.gemini/antigravity-cli/brain/conv-123/implementation_plan.md",
      ),
    ).toBe("plan");
    expect(
      classifyPlanArtifact(
        "C:\\Users\\Alice\\.claude\\plans\\refactor-login.md",
      ),
    ).toBe("plan");
    expect(classifyPlanArtifact("docs/plans/wp-111.md#L12")).toBe("plan");
    expect(classifyPlanArtifact("plans/roadmap.md")).toBe("plan");

    expect(classifyPlanArtifact("task.md")).toBe("tasks");
    expect(classifyPlanArtifact("TASKS.MD")).toBe("tasks");
    expect(
      classifyPlanArtifact(
        "C:\\Users\\Alice\\.gemini\\antigravity-cli\\brain\\conv-123\\task.md",
      ),
    ).toBe("tasks");

    expect(classifyPlanArtifact("walkthrough.md")).toBe("walkthrough");
    expect(classifyPlanArtifact("docs/SUMMARY.MD")).toBe("walkthrough");
    expect(
      classifyPlanArtifact(
        "/home/dev/.gemini/antigravity-cli/brain/conv-123/walkthrough.md:10",
      ),
    ).toBe("walkthrough");

    // Non-plan documents & images return null.
    expect(classifyPlanArtifact("README.md")).toBeNull();
    expect(classifyPlanArtifact("docs/architecture.md")).toBeNull();
    expect(classifyPlanArtifact("docs/plans/diagram.png")).toBeNull();
    expect(classifyPlanArtifact("")).toBeNull();
  });

  test("partitions workflow artifacts in plan -> tasks -> walkthrough order ahead of regular artifacts", () => {
    const items: ArtifactItem[] = [
      makeArtifact({ path: "README.md", lastSeq: 10 }),
      makeArtifact({ path: "walkthrough.md", lastSeq: 8 }),
      makeArtifact({ path: "assets/screen.png", kind: "image", lastSeq: 7 }),
      makeArtifact({ path: "task.md", lastSeq: 6 }),
      makeArtifact({
        path: "/home/u/.gemini/antigravity-cli/brain/c1/implementation_plan.md",
        lastSeq: 5,
      }),
    ];

    const { pinned, regular } = partitionPlanArtifacts(items);
    expect(pinned.map((entry) => entry.role)).toEqual([
      "plan",
      "tasks",
      "walkthrough",
    ]);
    expect(regular.map((item) => item.path)).toEqual([
      "README.md",
      "assets/screen.png",
    ]);
  });

  test("does not duplicate brain markdown link labels as phantom workspace artifacts", () => {
    const brainPlan =
      "/home/dev/.gemini/antigravity-cli/brain/conv-9/implementation_plan.md";
    const text = `Updated [implementation_plan.md](file://${brainPlan}) for review.`;
    expect(extractPathsFromMarkdown(text)).toEqual([`file://${brainPlan}`]);

    const collected = collectArtifacts({
      diffs: [],
      taskCwd: "/repo/Braid",
      items: [
        {
          id: "agent:brain-link",
          kind: "agent",
          seq: 2,
          ts: 2000,
          turnId: "t1",
          itemId: "msg-brain",
          streaming: false,
          text,
        },
      ],
    });
    expect(collected.map((item) => item.path)).toEqual([brainPlan]);
  });
});

describe("WP-111 Markdown checklist parser", () => {
  test("counts completed, in-progress, and pending tasks while ignoring fenced code blocks", () => {
    const md = [
      "# Task Checklist",
      "- [x] Setup schema",
      "  - [X] Add unit tests",
      "- [/] Build UI components",
      "* [ ] Wire integration",
      "1. [x] Verify accessibility",
      "",
      "```markdown",
      "- [x] Fake done inside backtick fence",
      "- [ ] Fake pending inside backtick fence",
      "```",
      "",
      "~~~md",
      "- [x] Fake done inside tilde fence",
      "~~~",
      "",
      "Inline ```code``` should not disable parsing below:",
      "+ [ ] Final handoff",
    ].join("\n");

    const progress = parseTaskChecklist(md);
    expect(progress.total).toBe(6);
    expect(progress.done).toBe(3);
    expect(progress.inProgress).toBe(1);
    expect(progress.pending).toBe(2);
    expect(progress.percent).toBe(50);
    expect(progress.items.map((item) => item.text)).toEqual([
      "Setup schema",
      "Add unit tests",
      "Build UI components",
      "Wire integration",
      "Verify accessibility",
      "Final handoff",
    ]);
  });

  test("returns zero counts when no checkboxes exist", () => {
    const progress = parseTaskChecklist("# Notes\n- Regular bullet\n");
    expect(progress).toEqual({
      total: 0,
      done: 0,
      inProgress: 0,
      pending: 0,
      percent: 0,
      items: [],
    });
  });
});

describe("WP-111 plan version snapshots, LCS diff, and section extraction", () => {
  test("deduplicates identical revisions, increments versions monotonically, and caps history at 10", () => {
    const taskId = "task-plan-ver";
    const path = "implementation_plan.md";

    const first = recordPlanSnapshot(taskId, path, "# Plan\r\nStep 1\r\n", {
      seq: 2,
    });
    expect(first.changed).toBe(true);
    expect(first.latest.version).toBe(1);

    // Same content with LF endings is deduplicated.
    const dup = recordPlanSnapshot(taskId, path, "# Plan\nStep 1\n", {
      seq: 3,
    });
    expect(dup.changed).toBe(false);
    expect(dup.latest.version).toBe(1);
    expect(getPlanVersions(taskId, path)).toHaveLength(1);

    // 11 more distinct edits -> total 12 versions, capped to latest 10 (v3..v12).
    for (let v = 2; v <= MAX_PLAN_VERSIONS + 2; v += 1) {
      const next = recordPlanSnapshot(taskId, path, `# Plan\nStep ${v}\n`, {
        seq: v + 2,
      });
      expect(next.changed).toBe(true);
      expect(next.latest.version).toBe(v);
    }

    const stored = getPlanVersions(taskId, path);
    expect(stored).toHaveLength(MAX_PLAN_VERSIONS);
    expect(stored[0]?.version).toBe(3);
    expect(stored[stored.length - 1]?.version).toBe(12);

    // Re-hydrating from localStorage preserves snapshots.
    resetPlanArtifactState(false);
    const rehydrated = getPlanVersions(taskId, path);
    expect(rehydrated).toHaveLength(MAX_PLAN_VERSIONS);
    expect(rehydrated[rehydrated.length - 1]?.version).toBe(12);
  });

  test("computes accurate line-level LCS diffs and handles edge cases", () => {
    const identical = computePlanDiff("a\nb\n", "a\r\nb\r\n");
    expect(identical.hasChanges).toBe(false);
    expect(identical.additions).toBe(0);
    expect(identical.deletions).toBe(0);
    expect(identical.unchanged).toBe(2);

    const fromEmpty = computePlanDiff("", "line 1\nline 2");
    expect(fromEmpty.additions).toBe(2);
    expect(fromEmpty.deletions).toBe(0);

    const prev = [
      "# Plan",
      "## Architecture",
      "- Poll server every 5s",
      "- Store in memory",
      "## Tests",
      "- Run unit tests",
    ].join("\n");
    const next = [
      "# Plan",
      "## Architecture",
      "- Subscribe to push events",
      "- Store in localStorage",
      "- Add version cap",
      "## Tests",
      "- Run unit tests",
    ].join("\n");

    const diff = computePlanDiff(prev, next);
    expect(diff.hasChanges).toBe(true);
    expect(diff.additions).toBe(3);
    expect(diff.deletions).toBe(2);
    expect(diff.unchanged).toBe(4);
    expect(
      diff.lines.filter((line) => line.kind === "removed").map((l) => l.text),
    ).toEqual(["- Poll server every 5s", "- Store in memory"]);
    expect(
      diff.lines.filter((line) => line.kind === "added").map((l) => l.text),
    ).toEqual([
      "- Subscribe to push events",
      "- Store in localStorage",
      "- Add version cap",
    ]);

    // Large document fallback stays exact in counts and fast.
    const bigOld = Array.from({ length: 600 }, (_, i) => `old-${i}`).join("\n");
    const bigNew = Array.from({ length: 600 }, (_, i) => `new-${i}`).join("\n");
    const bigDiff = computePlanDiff(bigOld, bigNew);
    expect(bigDiff.additions).toBe(600);
    expect(bigDiff.deletions).toBe(600);
  });

  test("extracts plan heading sections and falls back to paragraphs when unheaded", () => {
    const headed = extractPlanSections(
      [
        "# Overview",
        "Brief goal description.",
        "```bash",
        "# Not a heading inside code fence",
        "```",
        "## Implementation",
        "Modify ArtifactsPanel.",
      ].join("\n"),
    );
    expect(headed.map((s) => s.heading)).toEqual([
      "Overview",
      "Implementation",
    ]);
    expect(headed[0]?.startLine).toBe(1);
    expect(headed[1]?.startLine).toBe(6);

    const unheaded = extractPlanSections(
      "First paragraph line.\n\nSecond paragraph line.",
    );
    expect(unheaded).toHaveLength(2);
    expect(unheaded[0]?.startLine).toBe(1);
    expect(unheaded[1]?.startLine).toBe(3);
  });
});

describe("WP-111 annotations CRUD, prompt formatting, and walkthrough screenshot aggregation", () => {
  test("manages annotations per task+path and generates structured Markdown prompts", () => {
    const taskId = "task-ann-1";
    const path = "implementation_plan.md";

    const a1 = addPlanAnnotation(taskId, path, {
      sectionHeading: "Architecture",
      sectionLine: 12,
      quote: "Use polling every 5s",
      comment: "Switch to event subscription",
    });
    const a2 = addPlanAnnotation(taskId, path, {
      sectionHeading: "Architecture",
      sectionLine: 12,
      comment: "Also persist snapshots across reloads",
    });
    const a3 = addPlanAnnotation(taskId, path, {
      sectionHeading: "Verification",
      sectionLine: 30,
      comment: "Add Windows path tests",
    });

    expect(getPlanAnnotations(taskId, path)).toHaveLength(3);
    expect(
      updatePlanAnnotation(taskId, path, a3.id, {
        comment: "Add Windows and POSIX path tests",
      }),
    ).toBe(true);

    removePlanAnnotation(taskId, path, a2.id);
    const remaining = getPlanAnnotations(taskId, path);
    expect(remaining).toHaveLength(2);
    expect(remaining[0]?.id).toBe(a1.id);

    const zhPrompt = formatPlanAnnotationsPrompt({
      path,
      version: 2,
      annotations: remaining,
      locale: "zh-CN",
    });
    expect(zhPrompt).toContain("`implementation_plan.md` · v2，共 2 条");
    expect(zhPrompt).toContain("### Architecture (L12)");
    expect(zhPrompt).toContain("> Use polling every 5s");
    expect(zhPrompt).toContain("- Switch to event subscription");
    expect(zhPrompt).toContain("### Verification (L30)");
    expect(zhPrompt).toContain("- Add Windows and POSIX path tests");

    const enPrompt = formatPlanAnnotationsPrompt({
      path,
      version: 2,
      annotations: remaining,
      locale: "en",
    });
    expect(enPrompt).toContain(
      "## Implementation Plan Revision Requests (`implementation_plan.md` · v2, 2 notes)",
    );

    expect(
      buildApprovePlanPrompt({ path, version: 3, locale: "zh-CN" }),
    ).toContain("v3");
    expect(
      buildApprovePlanPrompt({ path, version: 3, locale: "en" }),
    ).toContain("v3");

    clearPlanAnnotations(taskId, path);
    expect(getPlanAnnotations(taskId, path)).toHaveLength(0);
  });

  test("aggregates walkthrough screenshots prioritizing explicit refs, then same folder, then other images", () => {
    const brainDir = "/home/dev/.gemini/antigravity-cli/brain/conv-1";
    const walkthrough = makeArtifact({
      path: `${brainDir}/walkthrough.md`,
      directory: brainDir,
    });
    const referencedImg = makeArtifact({
      path: "assets/explicit-ref.png",
      directory: "assets",
      kind: "image",
    });
    const brainImg = makeArtifact({
      path: `${brainDir}/capture-1.png`,
      directory: brainDir,
      kind: "image",
    });
    const otherImg = makeArtifact({
      path: "docs/other.png",
      directory: "docs",
      kind: "image",
    });

    const related = findWalkthroughScreenshots(
      walkthrough,
      [walkthrough, otherImg, brainImg, referencedImg],
      "See screenshot ![verified](assets/explicit-ref.png) for details.",
      "/repo",
    );
    expect(related.map((item) => item.path)).toEqual([
      "assets/explicit-ref.png",
      `${brainDir}/capture-1.png`,
      "docs/other.png",
    ]);
  });
});
