import type { PermissionOption } from "@braid/protocol-ts";
import { describe, expect, test } from "vitest";
import { countUnifiedDiffLines, parseApprovalDetail } from "./detail";
import {
  formatResolutionLabel,
  localizeOptionLabel,
  matchApprovalShortcutEvent,
  matchNextAttentionShortcutEvent,
  NEXT_ATTENTION_SHORTCUT,
  resolveShortcutOption,
  shortcutHintsForOptions,
  shortcutKeyForKind,
} from "./shortcuts";

const fullOptions: PermissionOption[] = [
  { id: "allow_once", label: "允许一次", kind: "allowOnce" },
  { id: "allow_always", label: "总是允许", kind: "allowAlways" },
  { id: "reject_once", label: "拒绝", kind: "rejectOnce" },
  { id: "reject_always", label: "总是拒绝", kind: "rejectAlways" },
];

const agyOptions: PermissionOption[] = [
  { id: "allow", label: "Allow", kind: "allowOnce" },
  { id: "deny", label: "Deny", kind: "rejectOnce" },
];

describe("approval shortcut mapping", () => {
  test("maps Y / A / N to allowOnce / allowAlways / rejectOnce regardless of case", () => {
    expect(shortcutKeyForKind("allowOnce")).toBe("Y");
    expect(shortcutKeyForKind("allowAlways")).toBe("A");
    expect(shortcutKeyForKind("rejectOnce")).toBe("N");
    expect(shortcutKeyForKind("rejectAlways")).toBeNull();

    expect(resolveShortcutOption(fullOptions, "y")?.id).toBe("allow_once");
    expect(resolveShortcutOption(fullOptions, "Y")?.id).toBe("allow_once");
    expect(resolveShortcutOption(fullOptions, "a")?.id).toBe("allow_always");
    expect(resolveShortcutOption(fullOptions, "A")?.id).toBe("allow_always");
    expect(resolveShortcutOption(fullOptions, "n")?.id).toBe("reject_once");
    expect(resolveShortcutOption(fullOptions, "N")?.id).toBe("reject_once");
    expect(resolveShortcutOption(fullOptions, "x")).toBeNull();
  });

  test("returns null when agent omits the option kind (e.g. agy without allowAlways)", () => {
    expect(resolveShortcutOption(agyOptions, "y")?.id).toBe("allow");
    expect(resolveShortcutOption(agyOptions, "n")?.id).toBe("deny");
    expect(resolveShortcutOption(agyOptions, "a")).toBeNull();
    expect(resolveShortcutOption(agyOptions, "A")).toBeNull();

    const rejectAlwaysOnly: PermissionOption[] = [
      { id: "never", label: "Never", kind: "rejectAlways" },
    ];
    expect(resolveShortcutOption(rejectAlwaysOnly, "n")).toBeNull();
  });

  test("assigns shortcut hints to at most one option per PermissionKind", () => {
    const duplicateKindOptions: PermissionOption[] = [
      { id: "a1", label: "Allow 1", kind: "allowOnce" },
      { id: "a2", label: "Allow 2", kind: "allowOnce" },
      { id: "r1", label: "Deny", kind: "rejectOnce" },
    ];
    const hints = shortcutHintsForOptions(duplicateKindOptions);
    expect(hints.get("a1")).toBe("Y");
    expect(hints.has("a2")).toBe(false);
    expect(hints.get("r1")).toBe("N");
  });

  test("ignores modified keys, IME composition, repeats, and editable targets", () => {
    const button = document.createElement("button");
    const textarea = document.createElement("textarea");
    const input = document.createElement("input");
    const editable = document.createElement("div");
    editable.contentEditable = "true";
    // jsdom does not always flip isContentEditable from property alone.
    Object.defineProperty(editable, "isContentEditable", { value: true });

    const base = {
      key: "y",
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      isComposing: false,
      repeat: false,
      target: button,
    };

    expect(matchApprovalShortcutEvent(base, fullOptions)?.id).toBe(
      "allow_once",
    );
    expect(
      matchApprovalShortcutEvent({ ...base, ctrlKey: true }, fullOptions),
    ).toBeNull();
    expect(
      matchApprovalShortcutEvent({ ...base, metaKey: true }, fullOptions),
    ).toBeNull();
    expect(
      matchApprovalShortcutEvent({ ...base, altKey: true }, fullOptions),
    ).toBeNull();
    expect(
      matchApprovalShortcutEvent({ ...base, isComposing: true }, fullOptions),
    ).toBeNull();
    expect(
      matchApprovalShortcutEvent({ ...base, repeat: true }, fullOptions),
    ).toBeNull();
    expect(
      matchApprovalShortcutEvent({ ...base, target: textarea }, fullOptions),
    ).toBeNull();
    expect(
      matchApprovalShortcutEvent({ ...base, target: input }, fullOptions),
    ).toBeNull();
    expect(
      matchApprovalShortcutEvent({ ...base, target: editable }, fullOptions),
    ).toBeNull();
  });

  test("formats resolved status labels across permission kinds", () => {
    expect(formatResolutionLabel(fullOptions, "allow_once")).toBe("已允许");
    expect(formatResolutionLabel(fullOptions, "allow_always")).toBe(
      "已允许（总是）",
    );
    expect(formatResolutionLabel(fullOptions, "reject_once")).toBe("已拒绝");
    expect(formatResolutionLabel(fullOptions, "reject_always")).toBe(
      "已拒绝（总是）",
    );
    expect(formatResolutionLabel(fullOptions, "custom-id")).toBe("custom-id");
  });

  test("localizes standard Allow / Deny labels by locale while preserving custom labels", () => {
    expect(
      localizeOptionLabel({ kind: "allowOnce", label: "Allow" }, "zh-CN"),
    ).toBe("允许");
    expect(
      localizeOptionLabel({ kind: "rejectOnce", label: "Deny" }, "zh-CN"),
    ).toBe("拒绝");
    expect(
      localizeOptionLabel(
        { kind: "allowAlways", label: "Always Allow" },
        "zh-CN",
      ),
    ).toBe("总是允许");
    expect(
      localizeOptionLabel({ kind: "allowOnce", label: "Allow" }, "en"),
    ).toBe("Allow");
    expect(
      localizeOptionLabel({ kind: "rejectOnce", label: "Deny" }, "en"),
    ).toBe("Deny");
    expect(
      localizeOptionLabel(
        { kind: "allowOnce", label: "Allow git status for session" },
        "zh-CN",
      ),
    ).toBe("Allow git status for session");
  });

  test("matches Alt+Shift+N next-attention shortcut and ignores edits, repeats, and extra modifiers", () => {
    expect(NEXT_ATTENTION_SHORTCUT).toBe("Alt+Shift+N");
    const button = document.createElement("button");
    const input = document.createElement("input");
    const base = {
      key: "N",
      code: "KeyN",
      ctrlKey: false,
      metaKey: false,
      altKey: true,
      shiftKey: true,
      isComposing: false,
      repeat: false,
      target: button,
    };

    expect(matchNextAttentionShortcutEvent(base)).toBe(true);
    expect(
      matchNextAttentionShortcutEvent({ ...base, key: "˜", code: "KeyN" }),
    ).toBe(true);
    expect(matchNextAttentionShortcutEvent({ ...base, altKey: false })).toBe(
      false,
    );
    expect(matchNextAttentionShortcutEvent({ ...base, shiftKey: false })).toBe(
      false,
    );
    expect(matchNextAttentionShortcutEvent({ ...base, ctrlKey: true })).toBe(
      false,
    );
    expect(matchNextAttentionShortcutEvent({ ...base, metaKey: true })).toBe(
      false,
    );
    expect(
      matchNextAttentionShortcutEvent({ ...base, isComposing: true }),
    ).toBe(false);
    expect(matchNextAttentionShortcutEvent({ ...base, repeat: true })).toBe(
      false,
    );
    expect(matchNextAttentionShortcutEvent({ ...base, target: input })).toBe(
      false,
    );
  });
});

describe("parseApprovalDetail", () => {
  test("extracts command from title and preserves plain description", () => {
    const parsed = parseApprovalDetail({
      title: "运行命令：node scripts/check-migration.mjs --dry-run",
      detail: "将在本地工作区以只读模式检查迁移脚本。",
    });
    expect(parsed.command).toBe("node scripts/check-migration.mjs --dry-run");
    expect(parsed.description).toBe("将在本地工作区以只读模式检查迁移脚本。");
    expect(parsed.diff).toBeNull();
  });

  test("extracts command and description from ACP raw_input JSON", () => {
    const parsed = parseApprovalDetail({
      title: "Run command",
      detail: JSON.stringify({
        CommandLine: "git status --short",
        toolSummary: "检查工作区状态",
      }),
    });
    expect(parsed.command).toBe("git status --short");
    expect(parsed.description).toBe("检查工作区状态");
    expect(parsed.rawCode).toBeNull();
  });

  test("extracts unified diff stats and file path from detail", () => {
    const unified = [
      "--- a/src/auth/login.ts",
      "+++ b/src/auth/login.ts",
      "@@ -1,3 +1,4 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
    ].join("\n");

    expect(countUnifiedDiffLines(unified)).toEqual({
      additions: 2,
      deletions: 1,
    });

    const parsed = parseApprovalDetail({
      title: "编辑 src/auth/login.ts",
      detail: unified,
    });
    expect(parsed.diff).toEqual({
      unified,
      path: "src/auth/login.ts",
      additions: 2,
      deletions: 1,
    });
    expect(parsed.description).toBeNull();
  });
});
