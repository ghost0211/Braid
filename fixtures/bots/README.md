# Braid Bots Shared Fixtures (Contract v1.66)

本目录由 WP-154 冻结，供下游工作包 **WP-155 / WP-156 / WP-157 / WP-158 / WP-160 / WP-161** 共享，Rust 与 TypeScript 直接读取同一份 JSON 文件，不做手工副本。

## 目录清单

```text
fixtures/bots/
├─ README.md                              # 本说明文档
├─ profiles/
│  └─ handoff-inspector.json              # 标准 BotProfile 样例（交接检查员）
├─ plans/
│  ├─ valid-two-items.json                # 合法两项 BotPlanDraft（对齐技术方案 §4.3）
│  ├─ valid-single-item-cjk.json          # 合法单项中文/空格/换行 BotPlanDraft
│  └─ invalid-cases.json                  # 非法/恶意计划与确认输入样例集（24 例，供 WP-156 必测）
└─ runs/
   ├─ direct-answer.json                  # 直接回答（answer -> review，未运行验收脚本标 unverified）
   ├─ plan-awaiting.json                  # 两项待确认计划（awaitingPlan，确认前零 Worker）
   ├─ plan-confirmed-executing.json       # 确认后的两项计划执行中（同 baseCommit、独立 Worktree）
   ├─ awaiting-approval-and-question.json # 并发待审批（waitingApproval）与待答问卷（waitingQuestion）
   ├─ partial-failure.json                # 部分成功/部分 MaxTokens 未完成与用量不完整（partial）
   ├─ budget-blocked.json                 # 每日 Step 预算耗尽阻止未启动项（blocked -> partial）
   ├─ cancelled.json                      # 用户取消（cancelled / userCancelled）
   ├─ reconciling.json                    # 停止或重启状态未证实（reconciling / stopUnverified，仍占槽）
   └─ interrupted.json                    # 重启核对证实已停且无完整结果（interrupted / interruptedOnRestart）
```

## 约束说明

1. `profiles/*.json` 必须可直接反序列化为 `braid_protocol::BotProfile` 并往返一致。
2. `plans/valid-*.json` 必须可直接反序列化为 `braid_protocol::BotPlanDraft`（`deny_unknown_fields`）并满足 `BOT_LIMITS`。
3. `plans/invalid-cases.json` 中 `draftCases` 的每条 `raw` 均为原始协调器输出字符串，涵盖重复 JSON 键、未知字段、额外前后文本、Markdown 代码围栏、嵌套计划、非法版本、空列表、超限、未授权 `targetKey`、UTF-8 字节超限（含 4 KiB 单项提示与 32 KiB 计划总长）及参数/环境变量/路径/ID 注入；`confirmCases` 涵盖重复 ID、新增伪造 ID、空确认、未授权目标和未知字段注入。
4. `runs/*.json` 必须全部可直接反序列化为 `braid_protocol::BotRun` 并往返一致；所有未执行真实脚本的样例均保持 `verificationStatus: "unverified"` 与 `hasVerificationEvidence: false`。
