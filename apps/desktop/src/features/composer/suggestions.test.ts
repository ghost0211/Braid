import type { SlashCommand } from "@braid/protocol-ts";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  buildCommandSuggestions,
  classifySlashCommand,
  getFavoriteCommands,
  isFavoriteCommand,
  normalizeCommandName,
  suggestionAt,
  toggleFavoriteCommand,
} from "./suggestions";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe("WP-116 slash command classification, grouping, favorites, and hints", () => {
  test("classifySlashCommand recognizes Chinese/English tags, namespaces, and known built-ins", () => {
    expect(
      classifySlashCommand({
        name: "release-notes",
        description: "[技能] 生成发版说明",
        inputHint: "<tag>",
      }),
    ).toEqual({ category: "skill", cleanDescription: "生成发版说明" });

    expect(
      classifySlashCommand({
        name: "pi-review",
        description: "[扩展] Pi 扩展命令",
        inputHint: null,
      }),
    ).toEqual({ category: "extension", cleanDescription: "Pi 扩展命令" });

    expect(
      classifySlashCommand({
        name: "bugfix",
        description: "[模板] 问题排查模板",
        inputHint: null,
      }),
    ).toEqual({ category: "template", cleanDescription: "问题排查模板" });

    expect(
      classifySlashCommand({
        name: "bench",
        description: "[项目] 运行性能回归",
        inputHint: null,
      }),
    ).toEqual({ category: "project", cleanDescription: "运行性能回归" });

    expect(
      classifySlashCommand({
        name: "reload",
        description: "[内置] 重新加载配置",
        inputHint: null,
      }),
    ).toEqual({ category: "builtin", cleanDescription: "重新加载配置" });

    expect(
      classifySlashCommand({
        name: "stitch::generate-design",
        description: "生成 Stitch 界面方案",
        inputHint: null,
      }),
    ).toEqual({
      category: "skill",
      cleanDescription: "生成 Stitch 界面方案",
    });

    expect(
      classifySlashCommand({
        name: "project:deploy",
        description: "Deploy project",
        inputHint: "<env>",
      }),
    ).toEqual({ category: "project", cleanDescription: "Deploy project" });

    expect(
      classifySlashCommand({
        name: "plugin:lint",
        description: "Run plugin linter",
        inputHint: null,
      }),
    ).toEqual({
      category: "extension",
      cleanDescription: "Run plugin linter",
    });

    expect(
      classifySlashCommand({
        name: "compact",
        description: "压缩当前会话上下文",
        inputHint: null,
      }),
    ).toEqual({ category: "builtin", cleanDescription: "压缩当前会话上下文" });

    expect(
      classifySlashCommand({
        name: "review-pr",
        description: "Review pull requests",
        inputHint: "[pr-number]",
      }),
    ).toEqual({
      category: "skill",
      cleanDescription: "Review pull requests",
    });
  });

  test("buildCommandSuggestions orders groups as favorites -> skill -> projectExtension -> builtin and preserves inputHint", () => {
    const commands: SlashCommand[] = [
      {
        name: "compact",
        description: "[内置] 压缩上下文",
        inputHint: null,
      },
      {
        name: "review",
        description: "审阅当前改动",
        inputHint: "[branch:<分支名>]",
      },
      {
        name: "pi-ext",
        description: "[扩展] 外部扩展命令",
        inputHint: "[--verbose]",
      },
      {
        name: "deploy-template",
        description: "[模板] 发布检查模板",
        inputHint: "<env>",
      },
      {
        name: "repo-check",
        description: "[项目] 运行项目脚本",
        inputHint: null,
      },
      {
        name: "review-pr",
        description: "审阅 Pull Request",
        inputHint: "[pr-number]",
      },
      {
        name: "stitch::generate-design",
        description: "生成界面方案",
        inputHint: "<prompt>",
      },
    ];

    const favorites = new Set<string>(["review", "stitch::generate-design"]);
    const options = buildCommandSuggestions(commands, "", favorites);

    expect(
      options.map((o) => [o.label, o.group, o.category, o.favorite]),
    ).toEqual([
      ["/review", "favorites", "builtin", true],
      ["/stitch::generate-design", "favorites", "skill", true],
      ["/review-pr", "skill", "skill", false],
      ["/pi-ext", "projectExtension", "extension", false],
      ["/deploy-template", "projectExtension", "template", false],
      ["/repo-check", "projectExtension", "project", false],
      ["/compact", "builtin", "builtin", false],
    ]);

    // Parameter hints and stripped descriptions stay intact for UI rendering.
    expect(options[0].inputHint).toBe("[branch:<分支名>]");
    expect(options[2].inputHint).toBe("[pr-number]");
    expect(options[3].detail).toBe("外部扩展命令");
    expect(options[3].inputHint).toBe("[--verbose]");
    expect(options[6].detail).toBe("压缩上下文");
  });

  test("buildCommandSuggestions filters by name, description, and inputHint while keeping contiguous groups", () => {
    const commands: SlashCommand[] = [
      {
        name: "review",
        description: "审阅当前改动",
        inputHint: "[branch:<分支名>]",
      },
      {
        name: "review-pr",
        description: "审阅 PR",
        inputHint: "[pr-number]",
      },
      {
        name: "goal",
        description: "设定会话目标",
        inputHint: "<goal> | clear",
      },
    ];

    const byPrefix = buildCommandSuggestions(
      commands,
      "rev",
      new Set<string>(),
    );
    expect(byPrefix.map((o) => [o.label, o.group])).toEqual([
      ["/review-pr", "skill"],
      ["/review", "builtin"],
    ]);

    const byHint = buildCommandSuggestions(
      commands,
      "clear",
      new Set<string>(),
    );
    expect(byHint.map((o) => o.label)).toEqual(["/goal"]);
    expect(byHint[0].inputHint).toBe("<goal> | clear");
  });

  test("favorite commands normalize leading slashes, persist in localStorage, and toggle cleanly", () => {
    expect(normalizeCommandName(" /Review-PR ")).toBe("review-pr");
    expect(getFavoriteCommands()).toEqual([]);
    expect(isFavoriteCommand("review-pr")).toBe(false);

    toggleFavoriteCommand("/Review-PR");
    expect(getFavoriteCommands()).toEqual(["review-pr"]);
    expect(isFavoriteCommand("review-pr")).toBe(true);
    expect(isFavoriteCommand("/REVIEW-PR")).toBe(true);

    toggleFavoriteCommand("compact");
    expect(getFavoriteCommands()).toEqual(["compact", "review-pr"]);

    toggleFavoriteCommand("review-pr");
    expect(getFavoriteCommands()).toEqual(["compact"]);
    expect(isFavoriteCommand("review-pr")).toBe(false);
  });

  test("suggestionAt detects namespaced slash commands and file references", () => {
    expect(suggestionAt("/stitch::gen", 12)).toEqual({
      kind: "command",
      query: "stitch::gen",
      start: 0,
      end: 12,
    });
    expect(suggestionAt("hello @src/app", 14)).toEqual({
      kind: "file",
      query: "src/app",
      start: 6,
      end: 14,
    });
  });
});
