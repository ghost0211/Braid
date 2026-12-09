# WP-72 时间轴圆点长条视觉统一与远程桌面运行态圆环动效修复

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.1.2 体验打磨 |
| 类型 | 纯前端 CSS 精修 |
| 依赖 | `main`（已合并 WP-70、WP-71） |
| 契约变更 | 无（严禁修改 `crates/braid-protocol` 与 `@braid/protocol-ts`） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖） |
| 分支 | `wp/72-timeline-and-spinner-polish` |
| Worktree | `d:\proj\Braid-wp72` |

## 背景与实机现象

在 `v0.1.1` 实机使用中发现两处纯视觉与动效细节问题：

1. **左侧对话时间轴圆点与小长条样式不协调（WP-70 遗留）**：
   - WP-70 把小长条压细到了 `3px × 12px`，而圆点仍是 `5px × 5px`，视觉粗细失衡（参考 Antigravity 桌面版，小长条与圆点应严格等宽，长条即圆点的纵向拉长）；
   - WP-70 把小长条容器高度改为 `18px` 并新增了相邻交界 `margin-top: 3px`，导致长条与首颗圆点之间的净间距变成 `8px`，是圆点间距 `4px` 的两倍；
   - 颜色和尺寸拆成三套互不相容的风格（浅灰长条 + 深灰实色圆点 + 放大 `1.3` 倍的亮蓝当前点），破坏了时间轴应有的低干扰和谐节奏。
2. **远程桌面（RDP）或减弱动态效果下运行中圆环彻底静止**：
   - Windows 远程桌面会话会自动关闭系统客户端动画，导致 WebView2 启动时进入 `prefers-reduced-motion: reduce` 状态（且切回本地屏幕不重启不会清除）。
   - `ui.css`、`shell.css` 与 `conversation.css` 在 `@media (prefers-reduced-motion: reduce)` 中将运行中状态环写死了 `animation: none`，使侧栏、看板和对话区的运行中圆环全部定格在 12 点钟方向，看起来像卡死或未运行。

## 负责范围

- `apps/desktop/src/features/conversation/conversation.css`（`.turn-timeline-*` 样式统一与运行态减弱动态降级）
- `apps/desktop/src/styles/ui.css`（`.ui-status[data-status="running"] > span` 在 `prefers-reduced-motion: reduce` 下改为温和慢转）
- `apps/desktop/src/styles/shell.css`（`.task-row-status-dot[data-kind="running"|"starting"] > span` 在 `prefers-reduced-motion: reduce` 下改为温和慢转）
- 如需补充样式/动效断言单测，可补充至 `apps/desktop/src/features/conversation/TurnTimelineRail.test.tsx` 或 `apps/desktop/src/components/ui/status.test.tsx`

### 红线（不得修改）
- 纯前端样式精修，严禁修改任何 Rust 代码、契约文件、IPC 类型、`apps/desktop/src/styles/tokens.css` 与 `docs/STATUS.md`；
- 颜色只允许使用 `styles/tokens.css` 中已有语义 token；
- 严禁改动 `TurnTimelineRail` 手风琴分组交互逻辑（保留 WP-70 与 WP-71 全部功能行为）；
- 严禁推送远端、严禁打 tag、严禁合并 `main`。

## 具体实现要求

### 1. 时间轴小圆点与小长条和谐比例与配色统一（`apps/desktop/src/features/conversation/conversation.css`）

1. **严格等宽**：
   - `.turn-timeline-node > span`（圆点）：保持 `width: 5px; height: 5px; border-radius: 999px;`；
   - `.turn-timeline-node[data-kind="dayPill"] > span`（小长条）：改为 **`width: 5px; height: 12px;`**，与圆点严格等宽，视觉上呈现同一套几何语言。
2. **全链路均匀净间距（`4px`）**：
   - 删除 `.turn-timeline-node[data-kind="dayPill"] + .turn-timeline-node[data-kind="dot"]` 与反向规则的 `margin-top: 3px`；
   - `.turn-timeline-node` 保持 `height: 9px`（`5px` 圆点上下各 `2px`）；
   - `.turn-timeline-node[data-kind="dayPill"]` 恢复 `height: 16px`（`12px` 长条上下各 `2px`）；
   - 结果：长条与长条、长条与圆点、圆点与圆点之间的边缘净间距全部严格统一为 **`4px`**。
3. **安静统一的深浅双主题配色**：
   - 所有未激活节点（长条和圆点共用同一颜色，不再分裂）：`.turn-timeline-node` 使用 `color: var(--text-tertiary)`，`.turn-timeline-node > span` 使用 `background: currentColor; opacity: 0.55;`（浅色模式呈现柔和浅灰，深色模式呈现克制暗灰，互不抢戏）；删除 `.turn-timeline-node[data-kind="dayPill"]` 单独覆写的 `color`。
   - 当前活跃圆点（`.turn-timeline-node[aria-current="location"] > span`）：使用高对比主题中性色 **`background: var(--text-primary); opacity: 1;`**，**移除 `var(--accent)` 亮蓝色与 `transform: scale(1.3)` 变形放大**，保持与未激活圆点完全一致的 `5px` 尺寸，一眼锁定位置又极致协调。
   - 悬浮 / 聚焦 / 展开浮层态（`.turn-timeline-node:is(:hover, :focus-visible, [aria-expanded="true"]) > span`）：保持柔和反馈（`background: var(--text-primary); opacity: 0.85; transform: scale(1.08);`，当同时处于 `aria-current="location"` 时保持 `opacity: 1`）。
   - 保留 `@media (prefers-reduced-motion: no-preference)` 下的轻柔切态过渡（`opacity` / `background-color` / `transform` 160ms）。

### 2. 远程桌面 / 减弱动态模式下保留功能性运行态微动效（`ui.css`、`shell.css`、`conversation.css`）

- 保持 `tokens.css` 的 `--motion-fast: 0ms; --motion-standard: 0ms` 与其他页面级/装饰性入场过渡在 `prefers-reduced-motion: reduce` 下禁用。
- 针对小型功能性“运行中”状态指示器，不再将其置为 `animation: none` 导致定格假死，而是降速为温和、低频、不晃眼的指示动效：
  1. `apps/desktop/src/styles/ui.css`（约 460 行）：`@media (prefers-reduced-motion: reduce)` 下将 `.ui-status[data-status="running"] > span` 改为 `animation-duration: 2.2s;`（保留 `ui-spin` 柔和慢转）；
  2. `apps/desktop/src/styles/shell.css`（约 1052 行）：`@media (prefers-reduced-motion: reduce)` 下将 `.task-row-status-dot[data-kind="running"] > span, .task-row-status-dot[data-kind="starting"] > span` 改为 `animation-duration: 2.2s;`；
  3. `apps/desktop/src/features/conversation/conversation.css`（约 1519 行）：`@media (prefers-reduced-motion: reduce)` 下将 `.spin, .conversation-starting svg` 改为 `animation-duration: 2.2s;`，`.conversation-thinking-dots::after` 改为 `animation-duration: 2.4s;`。

## 验收标准

- [ ] 左侧时间轴圆点（`5px × 5px`）与小长条（`5px × 12px`）严格等宽，长条之间、长条与圆点、圆点之间边缘净间距全部统一为 `4px`，未激活节点同色安静，当前活跃点为等尺寸高对比中性色，深色与浅色主题均视觉协调。
- [ ] 在浏览器（Edge / Playwright）分别验证正常模式与 `emulateMedia({ reducedMotion: "reduce" })` 模式下，侧栏与看板的运行中圆环均持续平稳旋转（减弱动态下为 2.2s 慢速旋转而非静止在 12 点钟方向）。
- [ ] 保存至少 2 张验收截图到 `docs/handoff/assets/wp72-*.png`（分别展示浅色模式与深色模式下的时间轴长条+圆点和谐效果及运行态指示）。
- [ ] `pnpm check` 全绿，写 `docs/handoff/WP-72.md`。

## 交接

`docs/handoff/WP-72.md`。
