import type { FileChangeKind, ToolKind, ToolStatus } from "@braid/protocol-ts";
import { describe, expect, test } from "vitest";
import type { TranscriptItem } from "../../stores/transcript";
import {
  countNewConversationRows,
  relativeWorkspacePath,
} from "./ConversationView";
import { buildConversationRows, summarizeActivityGroup } from "./rows";

function tool(
  id: string,
  kind: ToolKind,
  status: ToolStatus = "completed",
  extra?: Partial<Extract<TranscriptItem, { kind: "tool" }>>,
): Extract<TranscriptItem, { kind: "tool" }> {
  return {
    id: `tool:${id}`,
    seq: Number(id.replace(/\D/g, "")) || 1,
    ts: 1,
    turnId: "turn-1",
    kind: "tool",
    itemId: id,
    toolKind: kind,
    title: `File src/${id}.ts`,
    input: null,
    locations: [{ path: `src/${id}.ts`, line: 1 }],
    status,
    output: null,
    ...extra,
  };
}

test("unread count uses visible rows even when activity has thousands of updates", () => {
  const old = tool("1", "read", "completed", { firstSeq: 1, seq: 10_004 });
  const update = tool("2", "execute", "completed", {
    firstSeq: 10_005,
    seq: 20_005,
  });
  const reply: TranscriptItem = {
    id: "agent:test",
    seq: 20_008,
    firstSeq: 20_006,
    ts: 1,
    turnId: "turn-1",
    kind: "agent",
    itemId: "test",
    text: "完成。",
    streaming: false,
  };
  expect(
    countNewConversationRows(
      buildConversationRows([old, update], "compact"),
      1,
    ),
  ).toBe(0);
  expect(
    countNewConversationRows(
      buildConversationRows([old, update, reply], "compact"),
      1,
    ),
  ).toBe(1);
});

function reasoning(
  id: string,
  streaming = false,
  durationMs: number | null = 1200,
): Extract<TranscriptItem, { kind: "reasoning" }> {
  return {
    id: `reasoning:${id}`,
    seq: 1,
    ts: 1,
    turnId: "turn-1",
    kind: "reasoning",
    itemId: id,
    text: "分析改动影响范围",
    streaming,
    durationMs,
  };
}

function fileItem(
  id: string,
  path: string,
  change: FileChangeKind = "modified",
): Extract<TranscriptItem, { kind: "file" }> {
  return {
    id: `file:${id}`,
    seq: 1,
    ts: 1,
    turnId: "turn-1",
    kind: "file",
    itemId: id,
    path,
    change,
    unifiedDiff: null,
  };
}

function planItem(id: string): Extract<TranscriptItem, { kind: "plan" }> {
  return {
    id: `plan:${id}`,
    seq: 1,
    ts: 1,
    turnId: "turn-1",
    kind: "plan",
    entries: [
      { content: "读取代码", status: "completed", priority: null },
      { content: "更新测试", status: "inProgress", priority: null },
    ],
  };
}

function permissionItem(
  id: string,
  resolved: boolean,
): Extract<TranscriptItem, { kind: "permission" }> {
  return {
    id: `permission:${id}`,
    seq: 1,
    ts: 1,
    turnId: "turn-1",
    kind: "permission",
    requestId: id,
    itemId: null,
    title: "运行命令：cargo test",
    detail: null,
    options: [{ id: "allow", label: "Allow", kind: "allowOnce" }],
    resolution: resolved ? { optionId: "allow", byPolicy: false } : null,
  };
}

function errorItem(id: string): Extract<TranscriptItem, { kind: "error" }> {
  return {
    id: `error:${id}`,
    seq: 1,
    ts: 1,
    turnId: "turn-1",
    kind: "error",
    message: "provider exited",
    recoverable: true,
    raw: null,
  };
}

function userItem(id: string): Extract<TranscriptItem, { kind: "user" }> {
  return {
    id: `user:${id}`,
    seq: 1,
    ts: 1,
    turnId: id,
    kind: "user",
    content: [{ text: { text: "请帮我排查问题" } }],
  };
}

function agentItem(id: string): Extract<TranscriptItem, { kind: "agent" }> {
  return {
    id: `agent:${id}`,
    seq: 1,
    ts: 1,
    turnId: "turn-1",
    kind: "agent",
    itemId: id,
    text: "已经修复并验证通过。",
    streaming: false,
  };
}

function notice(id: string, seq: number): TranscriptItem {
  return {
    id,
    seq,
    ts: seq,
    turnId: "turn-1",
    kind: "notice",
    level: "info",
    message: id,
  };
}

describe("buildConversationRows", () => {
  test("compact mode folds consecutive activity items into one activityGroup with stable key", () => {
    const baseItems: TranscriptItem[] = [
      userItem("t1"),
      reasoning("r1"),
      tool("read-1", "read"),
      tool("edit-2", "edit"),
      fileItem("f1", "src/app.ts"),
      planItem("t1"),
      permissionItem("p-resolved", true),
      agentItem("a1"),
    ];
    const rows = buildConversationRows(baseItems, "compact");
    expect(rows.map((r) => r.kind)).toEqual(["item", "activityGroup", "item"]);
    expect(rows[1].key).toBe("activity:reasoning:r1");
    expect(rows[1].items).toHaveLength(6);

    // Appending a new step to the same activity run keeps the exact same stable key.
    const streamedRows = buildConversationRows(
      [...baseItems.slice(0, -1), tool("exec-3", "execute", "inProgress")],
      "compact",
    );
    expect(streamedRows[1].kind).toBe("activityGroup");
    expect(streamedRows[1].key).toBe("activity:reasoning:r1");
    expect(streamedRows[1].items).toHaveLength(7);
  });

  test("pending approval, error, notice, user, and agent are never folded in any density", () => {
    const items: TranscriptItem[] = [
      userItem("t1"),
      reasoning("r1"),
      permissionItem("p-pending", false),
      tool("exec-1", "execute"),
      errorItem("e1"),
      notice("notice:1", 5),
      agentItem("a1"),
    ];

    for (const density of ["compact", "balanced", "detailed"] as const) {
      const rows = buildConversationRows(items, density);
      const pendingRow = rows.find((r) =>
        r.items.some((i) => i.id === "permission:p-pending"),
      );
      const errorRow = rows.find((r) =>
        r.items.some((i) => i.id === "error:e1"),
      );
      const noticeRow = rows.find((r) =>
        r.items.some((i) => i.id === "notice:1"),
      );
      const userRow = rows.find((r) => r.items.some((i) => i.id === "user:t1"));
      const agentRow = rows.find((r) =>
        r.items.some((i) => i.id === "agent:a1"),
      );

      expect(pendingRow?.kind).toBe("item");
      expect(errorRow?.kind).toBe("item");
      expect(noticeRow?.kind).toBe("item");
      expect(userRow?.kind).toBe("item");
      expect(agentRow?.kind).toBe("item");
    }
  });

  test("balanced mode groups three or more consecutive completed read/search tools of the same kind", () => {
    const rows = buildConversationRows(
      [
        tool("read-1", "read"),
        tool("read-2", "read"),
        tool("read-3", "read"),
        tool("read-4", "read"),
        notice("notice:1", 5),
      ],
      "balanced",
    );
    expect(rows).toHaveLength(2);
    expect(rows[0].kind).toBe("toolGroup");
    expect(rows[0].grouped).toBe(true);
    expect(rows[0].items).toHaveLength(4);
    expect(rows[1].kind).toBe("item");
    expect(rows[1].grouped).toBe(false);
  });

  test("balanced mode does not merge mixed kinds, running tools, or runs shorter than three", () => {
    const rows = buildConversationRows(
      [
        tool("read-1", "read"),
        tool("read-2", "read"),
        tool("search-3", "search"),
        tool("search-4", "search"),
        tool("search-5", "search", "inProgress"),
        notice("notice:1", 6),
        tool("read-7", "read"),
        tool("read-8", "read"),
        tool("read-9", "read"),
      ],
      "balanced",
    );
    expect(rows.map((row) => row.grouped)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(rows.at(-1)?.items).toHaveLength(3);
  });

  test("detailed mode never merges consecutive read tools or activity items", () => {
    const rows = buildConversationRows(
      [
        reasoning("r1"),
        tool("read-1", "read"),
        tool("read-2", "read"),
        tool("read-3", "read"),
        tool("read-4", "read"),
        fileItem("f1", "src/app.ts"),
      ],
      "detailed",
    );
    expect(rows).toHaveLength(6);
    expect(rows.every((row) => row.kind === "item" && !row.grouped)).toBe(true);
  });
});

describe("summarizeActivityGroup", () => {
  test("summarizes completed multi-step groups with category counts", () => {
    const summary = summarizeActivityGroup([
      reasoning("r1"),
      tool("read-1", "read"),
      tool("read-2", "read"),
      tool("edit-1", "edit"),
      fileItem("f1", "src/app.ts"),
      tool("exec-1", "execute", "completed", {
        title: "cargo test",
        input: { CommandLine: "cargo test" },
        locations: [],
      }),
    ]);
    expect(summary.active).toBe(false);
    expect(summary.failedCount).toBe(0);
    expect(summary.text).toBe(
      "已执行 6 步 · 思考 1 · 读取 2 · 编辑 2 · 命令 1",
    );
  });

  test("formats concise single-step summaries for command and file changes", () => {
    const cmd = summarizeActivityGroup([
      tool("exec-1", "execute", "completed", {
        title: "git status",
        input: { CommandLine: "git status" },
        locations: [],
      }),
    ]);
    expect(cmd.active).toBe(false);
    expect(cmd.text).toBe("执行命令 · git status");

    const file = summarizeActivityGroup(
      [fileItem("f1", "D:\\proj\\Braid\\src\\app.ts")],
      "D:\\proj\\Braid",
    );
    expect(file.active).toBe(false);
    expect(file.text).toBe("修改文件 · src/app.ts");
  });

  test("reports active streaming reasoning and running tools", () => {
    const thinking = summarizeActivityGroup([
      tool("read-1", "read"),
      reasoning("r1", true, null),
    ]);
    expect(thinking.active).toBe(true);
    expect(thinking.text).toBe("思考中…（共 2 步）");

    const running = summarizeActivityGroup([
      reasoning("r1"),
      tool("read-1", "read"),
      tool("exec-1", "execute", "inProgress", {
        title: "cargo test --workspace",
        input: { CommandLine: "cargo test --workspace" },
        locations: [],
      }),
    ]);
    expect(running.active).toBe(true);
    expect(running.text).toBe(
      "正在执行（共 3 步）· 运行 cargo test --workspace",
    );
  });

  test("keeps subagent tool calls as standalone rows in compact density", () => {
    const rows = buildConversationRows(
      [
        tool("read-1", "read"),
        tool("sub-1", "subagent", "inProgress", {
          title: "Explore: Audit auth middleware",
          locations: [],
        }),
        tool("read-2", "read"),
      ],
      "compact",
    );
    expect(rows.map((r) => r.kind)).toEqual([
      "activityGroup",
      "item",
      "activityGroup",
    ]);
    expect(rows[1]?.items[0]).toMatchObject({
      kind: "tool",
      toolKind: "subagent",
      itemId: "sub-1",
    });
  });
});

describe("relativeWorkspacePath", () => {
  test("normalizes Windows drive casing, file URIs, leading slashes, and line anchors", () => {
    expect(
      relativeWorkspacePath(
        "C:\\Users\\demo\\测试 工作区\\repo",
        "file:///c:/Users/demo/%E6%B5%8B%E8%AF%95%20%E5%B7%A5%E4%BD%9C%E5%8C%BA/repo/src/math.js#L5-L7",
      ),
    ).toBe("src/math.js");
    expect(
      relativeWorkspacePath("C:\\repo", "/C:/repo/src/auth/login.ts"),
    ).toBe("src/auth/login.ts");
    expect(relativeWorkspacePath("C:\\repo", "src/auth/login.ts#L10")).toBe(
      "src/auth/login.ts",
    );
    expect(relativeWorkspacePath("C:\\repo", "C:\\other\\secret.txt")).toBe(
      "C:/other/secret.txt",
    );
    expect(relativeWorkspacePath("C:\\repo", "./评审意见_04_治理方案.md")).toBe(
      "评审意见_04_治理方案.md",
    );
    expect(relativeWorkspacePath("C:\\repo", "././docs/a.md")).toBe(
      "docs/a.md",
    );
    expect(relativeWorkspacePath("C:\\repo", "../secret.txt")).toBe(
      "../secret.txt",
    );
  });
});
