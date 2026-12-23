import { beforeEach, describe, expect, test } from "vitest";
import {
  addSkinUserTag,
  getSkinUserTags,
  listAllUserSkinTags,
  MAX_USER_TAGS_PER_SKIN,
  normalizeUserSkinTag,
  pruneDeletedSkinTags,
  removeSkinUserTag,
  resetSkinUserTagsForTests,
  SKIN_USER_TAGS_STORAGE_KEY,
  toggleSkinUserTag,
} from "./skin-tags";

describe("skin user tags persistence store", () => {
  beforeEach(() => {
    resetSkinUserTagsForTests();
  });

  test("normalizes tags, splits commas, deduplicates case-insensitively, and enforces per-skin cap", () => {
    expect(normalizeUserSkinTag("  护眼   模式  ")).toBe("护眼 模式");
    expect(normalizeUserSkinTag(" , ; ")).toBeNull();

    expect(addSkinUserTag("catppuccin", "常用, 护眼，Night, night")).toBe(true);
    expect(getSkinUserTags("catppuccin")).toEqual(["常用", "护眼", "Night"]);

    // Duplicate addition is a no-op
    expect(addSkinUserTag("catppuccin", "NIGHT")).toBe(false);

    // Enforces MAX_USER_TAGS_PER_SKIN
    for (let i = 0; i < MAX_USER_TAGS_PER_SKIN + 4; i += 1) {
      addSkinUserTag("nord", `tag-${i}`);
    }
    expect(getSkinUserTags("nord").length).toBe(MAX_USER_TAGS_PER_SKIN);
  });

  test("toggles, removes, aggregates, persists to localStorage, and prunes deleted skins", () => {
    expect(toggleSkinUserTag("nord", "工作")).toBe(true);
    expect(toggleSkinUserTag("catppuccin", "工作")).toBe(true);
    expect(toggleSkinUserTag("catppuccin", "夜间")).toBe(true);

    const raw = window.localStorage.getItem(SKIN_USER_TAGS_STORAGE_KEY);
    expect(raw).toContain("工作");
    expect(raw).toContain("夜间");

    const parsed = JSON.parse(raw ?? "{}") as Record<string, string[]>;
    const summary = listAllUserSkinTags(parsed);
    expect(summary[0]).toEqual({ key: "工作", label: "工作", count: 2 });
    expect(summary[1]).toEqual({ key: "夜间", label: "夜间", count: 1 });

    // Toggle off removes cleanly
    expect(toggleSkinUserTag("nord", "工作")).toBe(false);
    expect(getSkinUserTags("nord")).toEqual([]);

    // Explicit remove and prune
    expect(removeSkinUserTag("catppuccin", "夜间")).toBe(true);
    expect(getSkinUserTags("catppuccin")).toEqual(["工作"]);

    pruneDeletedSkinTags("catppuccin");
    expect(getSkinUserTags("catppuccin")).toEqual([]);
  });
});
