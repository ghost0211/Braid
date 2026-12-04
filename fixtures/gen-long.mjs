#!/usr/bin/env node
/**
 * Deterministically generates fixtures/sessions/long.jsonl (~5000 transcript items)
 * for virtual scroll and reducer stress tests (WP-16 / WP-51).
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "sessions", "long.jsonl");

const CYCLES = 1666; // 1 user + 1666 * 3 (tool + file/notice + message) + 1 turnSeparator = 5000 items
const lines = [];

function pushEvent(event, delayMs = 0) {
  lines.push(JSON.stringify({ delayMs, event }));
}

pushEvent(
  {
    type: "turnStarted",
    turnId: "turn-long-1",
    content: [
      {
        text: {
          text: "/mock long 请遍历全仓库模块并输出详细巡检日志（压力测试场景）。",
        },
      },
    ],
  },
  0,
);

for (let i = 1; i <= CYCLES; i += 1) {
  const pad = String(i).padStart(4, "0");
  const modDir = `src/modules/mod-${String((i % 24) + 1).padStart(2, "0")}`;
  const filePath = `${modDir}/handler-${pad}.ts`;
  const toolId = `long-tool-${pad}`;
  const msgId = `long-msg-${pad}`;

  if (i % 250 === 0) {
    lines.push(JSON.stringify({ await: "cancel-point" }));
  }

  const kind = i % 3 === 0 ? "execute" : i % 2 === 0 ? "search" : "read";
  const title =
    kind === "execute"
      ? `pnpm test ${filePath}`
      : kind === "search"
        ? `Search handler_${pad} in ${modDir}`
        : `File ${filePath}`;

  pushEvent({
    type: "toolCallStarted",
    itemId: toolId,
    kind,
    title,
    input:
      kind === "execute"
        ? { CommandLine: `pnpm test ${filePath}`, WaitMsBeforeAsync: 5000 }
        : { Path: filePath },
    locations: kind === "execute" ? [] : [{ path: filePath, line: (i % 80) + 1 }],
  });

  pushEvent({
    type: "toolCallUpdated",
    itemId: toolId,
    status: "completed",
    title: null,
    output:
      kind === "execute"
        ? {
            terminal: {
              output: `PASS ${filePath} (3 tests, 4ms)\n`,
              exitCode: 0,
            },
          }
        : {
            text: {
              text: `Inspect ${filePath}: ok (batch #${pad})`,
            },
          },
    locations: null,
  });

  if (i % 5 === 0) {
    pushEvent({
      type: "fileChanged",
      itemId: `long-file-${pad}`,
      path: filePath,
      change: "modified",
      unifiedDiff: `--- a/${filePath}\n+++ b/${filePath}\n@@ -1,2 +1,2 @@\n-export const version = ${i - 1};\n+export const version = ${i};`,
    });
  } else {
    pushEvent({
      type: "notice",
      level: "info",
      message: `已完成模块批次 #${pad} 检查（${filePath}）`,
    });
  }

  pushEvent({
    type: "messageDelta",
    itemId: msgId,
    text: `第 ${i} / ${CYCLES} 项巡检完成：\`${filePath}\` 接口签名、边界校验与错误码均符合规范。`,
  });
  pushEvent({
    type: "messageDone",
    itemId: msgId,
  });
}

pushEvent({
  type: "turnCompleted",
  turnId: "turn-long-1",
  stopReason: "endTurn",
  usage: {
    input: 48200,
    output: 96400,
    cached: 32000,
    reasoning: 4200,
  },
  durationMs: 12480,
});

writeFileSync(outPath, `${lines.join("\n")}\n`, "utf8");
console.log(`Generated ${lines.length} JSONL lines (${1 + CYCLES * 3 + 1} items) at ${outPath}`);
