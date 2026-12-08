# WP-70 手风琴式对话轮次时间轴（按组动态展开小圆点与自动收拢小长条）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.1.1 体验打磨 |
| 类型 | 纯前端（UI / 交互） |
| 依赖 | `main`（已含 WP-59 / WP-63 / WP-69） |
| 契约变更 | 无（严禁修改 `crates/braid-protocol` 与 `@braid/protocol-ts`） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖） |
| 分支 | `wp/70-accordion-turn-timeline` |
| Worktree | `d:\proj\Braid-wp70` |

## 背景与目标

参考 Antigravity 桌面端的左侧对话轮次定位条交互，升级 Braid 现有的 `TurnTimelineRail`：

- **现状问题**：当前 `turn-timeline.ts` 写死了“只有今天永远展开为小圆点，今天之前的每一天永远固定为小长条”，点击历史小长条只能弹列表，不能把该组原地展开成小圆点，今天也不会自动收拢；另外单日或导入长会话若包含 40～80 轮，全部铺成小圆点会过长拥挤。
- **目标体验（单活手风琴时间轴）**：
  1. 整个时间轴按组组织，**任意时刻仅展开当前活跃的那一组为小圆点（`dot`），其余所有分组（无论是更早的上方分组，还是更晚的下方分组，包括“今天”）全部自动收拢为紧凑的竖向小长条（`dayPill`）**。
  2. 点击昨天的小长条：昨天原地展开为一个个小圆点并跳转定位到昨天，同时今天的小圆点自动收拢成底部的小长条；
  3. 再点击前天的小长条：前天展开为小圆点并跳转定位到前天，同时昨天重新收拢为中间的小长条，今天保持底部小长条；
  4. 用户通过滚轮浏览对话、搜索跳转、点“回到底部”或在悬浮预览列表里选中某轮时，只要当前可见轮次跨组，时间轴同样自动将新活跃分组展开为小圆点、旧分组收拢为小长条。

## 负责范围

- `apps/desktop/src/features/conversation/turn-timeline.ts`
- `apps/desktop/src/features/conversation/TurnTimelineRail.tsx`
- `apps/desktop/src/features/conversation/TurnTimelineRail.test.tsx`
- `apps/desktop/src/features/conversation/conversation.css`（仅 `.turn-timeline-*` 相关样式）
- 如确需微调滚底/跳转衔接，允许最小修改 `apps/desktop/src/features/conversation/ConversationView.tsx`（仅限与 `TurnTimelineRail` 交互的极少量代码，不得影响虚拟滚动或未读计数逻辑）

### 红线（不得修改）
- 严禁修改任何 Rust 代码、契约文件（`crates/braid-protocol/**`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/**`）、`apps/desktop/src/styles/tokens.css` 与 `docs/STATUS.md`；
- 颜色必须只使用 `styles/tokens.css` 已有 token；
- 严禁推送远端、严禁打 tag、严禁合并 `main`。

## 具体实现要求

### 1. 分组模型重构（`turn-timeline.ts`）

1. **按本地自然日分组 + 超长单日自动分段**：
   - 会话少于 2 轮（`turns.length < 2`）仍返回空（隐藏时间轴）。
   - 先按时间升序（时间相同时保持 `turnNumber` 升序）归入本地自然日（`YYYY-MM-DD`）。
   - 若某自然日轮次数 `<= 20`（`MAX_GROUP_TURNS = 20`）：该日作为 1 个独立分组，标题按友好中文生成：
     - 今天：`"今天"`
     - 昨天：`"昨天"`
     - 同年更早：`"{M}月{D}日{周X}"`（如 `12月6日周日`）
     - 跨年：`"{YYYY}年{M}月{D}日{周X}"`（如 `2025年12月31日周三`）
   - 若某自然日轮次数 `> 20`（常见于单日重度对话或从 Antigravity 导入的 60+ 轮同日会话）：按每段最多 20 轮顺序切分为多个连续分组（例如 63 轮切为 20、20、20、3 轮），key 保持稳定唯一（如 `2026-12-07#0`、`2026-12-07#1`），标题带清晰范围后缀（如 `"昨天 · 第 1–20 轮"`、`"今天 · 第 21–40 轮"`），确保单次展开的小圆点数量永远紧凑可控，不会撑爆视口高度。
2. **展开 / 收拢纯函数输出**：
   - 提供清晰的分组结构 `TurnTimelineGroup`（含 `key`、`title`、`timeRange`、`turns`）与节点映射函数 `groupTurnTimeline(turns, nowMs, expandedGroupKey?)`（或独立 `buildTurnTimelineGroups` + `flattenTurnTimeline`）：
     - 若未指定 `expandedGroupKey` 或该 key 不存在：默认展开最后一个分组（最新一组，通常是“今天”或最新分段）；
     - 仅 `group.key === resolvedExpandedKey` 的那一组输出为逐轮 `{ kind: "dot", key: turn.itemId, groupKey: group.key, turn }`；
     - 其余所有分组（不论在活跃组之前还是之后）输出为 `{ kind: "dayPill", key: group.key, turns: group.turns, title: group.title, timeRange: group.timeRange }`。
   - 保持 `extractTurnAnchors`、`findActiveTurnIndex`、`formatTurnTime`、`userMessageText` 既有导出与语义兼容。

### 2. 手风琴交互与状态同步（`TurnTimelineRail.tsx`）

1. **活跃分组双驱动（点击小长条 + 滚动自动联动）**：
   - 根据 `activeTurnNumber` 找到当前可见轮次所属分组 `activeGroupKey`（若无则回退到最后一组）。
   - 当 `activeGroupKey` 因滚动、点“回到底部”、搜索跳转或在浮层中选轮而变化时，展开组自动切换到新的 `activeGroupKey`（旧组自动收拢成小长条）。
   - **点击收拢的小长条（`data-kind="dayPill"`）**：
     - 立即关闭当前悬浮浮层；
     - 立即将该分组切换为唯一展开组（原地展开成小圆点，原展开组包括“今天”自动收拢为小长条）；
     - 调用 `onJump(node.turns[0])` 将对话定位到该分组首轮（使视口与时间轴当前活跃深色圆点完全一致，避免下一帧滚动把展开组拉回原处）；
     - 键盘触发点击时将焦点平滑转移到新展开组的首个小圆点（`preventScroll: true`），避免焦点丢失。
   - **悬浮 / 聚焦小长条**：
     - 保留既有悬浮预览浮层体验（鼠标移到小长条上弹出该组的标题、时间段、轮次数量和可点击的轮次清单，鼠标可无闪断移入列表并直接点击任意一轮跳转 + 自动展开该组）。
   - **点击 / 悬浮小圆点（`data-kind="dot"`）**：
     - 保留既有悬浮单轮预览 tooltip（用户提问、助手回复摘要、第 N / M 轮、时间）与点击精准跳转；
     - 当前活跃轮次的小圆点带 `aria-current="location"` 与明显高对比高亮。
   - 保持跨午夜自动刷新“今天 / 昨天”分组标题与自动滚入当前活跃节点（`track.scrollTop`）。

### 3. 视觉细节与动效精修（`conversation.css`）

- 参考 Antigravity 截图的克制极简视觉：
  - 小长条（`[data-kind="dayPill"] > span`）：纤细竖向圆角胶囊（如宽 `3px`、高 `12px`、圆角 `999px`），默认柔和低干扰色，悬浮时略加深/微放大，清晰区别于小圆点。
  - 小圆点（`[data-kind="dot"] > span`）：紧凑圆点（如 `4px～5px`），当前活跃轮次（`[aria-current="location"]`）使用更深/更醒目色（`var(--text-primary)` 或 `var(--accent)`）并略放大（如 `6px`），一眼锁定当前位置。
  - 组边界呼吸感：相邻小长条之间以及小长条与展开圆点群之间保留恰到好处的微距，既紧凑又能一眼看出上方收拢了几个组、中间展开了几轮、下方收拢了几个组。
  - 轻量过渡动效：在 `@media (prefers-reduced-motion: no-preference)` 下为节点展开/切态添加克制的微过渡（opacity/transform/color 约 140～180ms），不闪烁、不阻塞布局。
  - 深色与浅色双主题下对比度清晰自然，窄屏 `< 520px` 隐藏规则保持不变。

## 验收标准

- [ ] 多日会话（如前天 2 轮、昨天 3 轮、今天 4 轮）默认展开今天为 4 个小圆点，前天与昨天为上方 2 个小长条。
- [ ] 点击昨天小长条后：昨天展开为 3 个小圆点、今天自动收拢为下方 1 个小长条、前天保持上方 1 个小长条，且触发跳转到昨天首轮并高亮活跃圆点。
- [ ] 继续点击前天小长条后：前天展开为 2 个小圆点、昨天重新收拢为中间小长条、今天保持下方小长条，且触发跳转到前天首轮。
- [ ] 再点击今天小长条（或滚回/跳回今天某轮）后：今天重新展开为小圆点，前天与昨天重新收拢为上方小长条。
- [ ] 单日超长会话（例如单日 47 轮或导入 63 轮）按最多 20 轮自动分段，默认仅展开最新一段的小圆点、较早分段自动收拢为小长条，点击较早分段小长条同样手风琴切换。
- [ ] 悬浮小长条仍可预览该组轮次列表并直接点击某轮跳转且同步展开该组；悬浮小圆点仍展示单轮问答预览 tooltip；单轮会话仍隐藏时间轴。
- [ ] 在 `TurnTimelineRail.test.tsx` 补齐上述全部交互与边界用例；保存至少 2 张验收截图到 `docs/handoff/assets/wp70-*.png`（例如默认展开今天态 vs 点击昨天后展开昨天并收拢今天态）。
- [ ] `pnpm check` 全绿，写 `docs/handoff/WP-70.md`。

## 交接

`docs/handoff/WP-70.md`。
