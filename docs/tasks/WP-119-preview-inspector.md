# WP-119：浏览器预览元素选择与上下文回传

- **分支**：`wp/119-preview-inspector`
- **工作区**：`/home/chentao/projects/Braid-wp119`
- **契约版本**：**零契约变更**（纯前端、零 Rust 改动、零 SQLite 迁移、零新增外部依赖）
- **并行隔离**：与 `WP-117`、`WP-118`、`WP-120` 在全部业务源码文件 100% 零交集；仅修改 `apps/desktop/src/features/preview/**` 与 `apps/desktop/src/i18n/{zh-CN.ts, en.ts}` 末尾追加。

---

## 1. 背景与目标

Braid 右侧面板已内置轻量网页预览（WP-101），但前端开发调试样式或布局时，用户仍需要手动打开 DevTools 拷贝选择器、CSS、DOM 结构与位置描述再贴给 Agent。

本工作包为内置浏览器预览补齐「点击选元素 → 采集上下文 → 一键回传到当前会话输入框」闭环，同时诚实、安全地处理浏览器 `iframe` 同源与跨域限制：

1. **双通道安全元素拾取（`apps/desktop/src/features/preview/element-picker.ts` 与 `inspector-bridge.ts`）**：
   - **安全前置门禁**：仅允许本地开发地址（复用既有 `normalizePreviewUrl(url).isLocal === true`，如 `localhost` / `127.0.0.1` / `[::1]`）开启元素选择；外网远程站点禁用拾取按钮并给出清晰提示。
   - **通道 A：同源直连模式（Same-Origin Direct）**：当 `iframe.contentDocument` 可访问（同源预览或 `srcDoc`）时，注入轻量悬停高亮覆盖层与点击捕获监听（支持按 `Esc` 取消），自动采集：
     - 稳定唯一 CSS 选择器（优先 `data-testid` / `id` / 语义类名 + `nth-of-type` 路径）；
     - 标签名、可见文本摘要与精简外层 HTML（严格截断长度，并**自动脱敏** `<input type="password">` 的值、`data-token`/`data-secret`/`data-key`/`data-auth` 属性及内联敏感文本）；
     - 关键计算样式（`display`、`position`、`width`、`height`、`margin`、`padding`、`color`、`backgroundColor`、`fontSize`、`fontWeight`、`borderRadius`、`gap`）；
     - 页面位置 `boundingRect`（`x`、`y`、`width`、`height`）、当前页面 URL 与视口尺寸；
     - 可选元素区域预览图（SVG `foreignObject` / Canvas 可用时生成小尺寸 PNG base64；在跨域、Tainted Canvas 或 jsdom 等不支持环境下静默降级为纯结构化文本，绝不报错阻断）。
   - **通道 B：跨源本地开发页 `postMessage` 桥接协议（`braid:preview-inspector/v1`）**：
     - 针对本地开发服务（如 `http://localhost:5173`）与 Braid WebView 跨源导致父帧无法直接读 `contentDocument` 的真实场景，定义严格的双向 `postMessage` 协议（校验消息协议标识 `braid:preview-inspector/v1`、消息源 `event.source === iframe.contentWindow`、来源 origin 与当前 `isLocal` URL 严格匹配）；
     - 在 `inspector-bridge.ts` 提供可一键复制的极简开发期桥接脚本片段（纯 `<script>` 片段与 Vite 仅 `serve` 期 `transformIndexHtml` 插件片段），用户粘贴到自己的本地开发项目后即可与 Braid 预览面板无缝联动悬停高亮与点击回传；
     - 在工具栏下方诚实展示当前拾取通道状态：**「同源直连就绪」** / **「已连接开发页桥接」** / **「跨域限制：复制本地开发页桥接脚本」**（含一键复制按钮），绝不让用户点按钮后无声失败。
2. **选中元素确认卡与回传当前会话草稿（`PreviewPanel.tsx` + `preview.css`）**：
   - 在 `PreviewPanel` 工具栏新增「选择元素」切换按钮（`MousePointerClick` 图标，`aria-pressed`，`Esc` 退出选择态）；
   - 选中元素后在预览区下方/浮层展示紧凑的**元素上下文卡片**：展示 CSS 选择器、尺寸与坐标、关键样式 chips、可选缩略图，以及一个可选的一句话补充说明输入框（如「这个按钮向右移动 8px，颜色跟上面的按钮保持一致」）；
   - 点击「添加到输入框」后，通过纯函数 `formatPickedElementContext(picked, note?)` 生成结构化 Markdown 上下文块，直接调用既有 `useDraftsStore.getState().update(task.id, ...)` 追加到当前任务的输入框草稿（若有合法 PNG 缩略图且未超附件上限则同步追加到 `draft.images`），弹出 Toast 提示，**严禁自动替用户发送消息**；
   - 保留既有 `PreviewPanel` 地址栏、前进/后退/刷新、四档视口预设、本地 URL 芯片自动提取与全部既有 `preview.test.tsx` 行为 100% 兼容。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **桌面前端预览模块**：`apps/desktop/src/features/preview/**`（新增 `element-picker.ts`、`inspector-bridge.ts`、`element-picker.test.ts`，升级 `PreviewPanel.tsx`、`preview.css`、`preview.test.tsx`、`index.ts`）
- **双语词条**：`apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `preview.picker.*` 分区词条）
- **交接与任务卡**：`docs/tasks/WP-119-preview-inspector.md`、`docs/handoff/WP-119.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- 任何 Rust 文件（`crates/**`、`apps/desktop/src-tauri/**`）、`packages/protocol-ts/**`、`docs/contracts/**`
- `apps/desktop/src/lib/ipc/**`、`apps/desktop/src/stores/**`、`apps/desktop/src/app/**`
- `apps/desktop/src/features/{composer,compare,usage,workflows,changes,handoff,conversation,approvals,terminal,settings}/**`

---

## 3. 验收标准

1. **纯逻辑与安全脱敏测试（`apps/desktop/src/features/preview/element-picker.test.ts`）**：
   - 覆盖稳定 CSS 选择器生成（`data-testid` / `id` / 类名 / `nth-of-type` 路径）、敏感字段脱敏（`password` 输入值与 `data-token`/`data-secret` 绝不泄露）、超长 DOM 截断、`formatPickedElementContext` 格式化输出；
   - 覆盖 `postMessage` 桥接协议校验（接受合法 `isLocal` 同源 `braid:preview-inspector/v1` 消息，拒绝未知协议、错误 `source`、非匹配 origin 或非本地外网 origin）。
2. **UI 与草稿回传集成测试（`apps/desktop/src/features/preview/preview.test.tsx`）**：
   - 覆盖外网 URL 禁用元素选择、本地 URL 启用选择与 `Esc` 退出；
   - 覆盖同源 `iframe` 点击真实 DOM 元素采集并展示确认卡、填写补充指令后点击「添加到输入框」准确写入 `useDraftsStore` 当前任务草稿（不触发 `api.taskPrompt` 自动发送）；
   - 覆盖跨域 `postMessage` 接收 `ready` / `picked` 事件与一键复制桥接脚本；
   - `preview.css` 严守 `tokens.css` 变量，`tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-119.md`，在本分支提交，不推送、不合并 `main`。
