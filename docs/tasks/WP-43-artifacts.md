# WP-43 产物面板（Artifacts Panel）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M3 / M3-B |
| 类型 | Rust（小图读取增强）+ 前端 |
| 依赖 | WP-16（Markdown 渲染器）、WP-20（右面板） |
| 契约变更 | v1.12 兼容追加：仅在 `FileReadResult` 末尾追加可选字段 `data_base64: Option<String>` 与 `mime_type: Option<String>` |
| 新增依赖 | 无（零新增 Cargo / npm 依赖，纯标准 Rust Base64 编码） |
| 分支 | `wp/43-artifacts` |
| Worktree | `d:\proj\Braid-wp43` |

## 目标

落地 FR-ART-02：在右面板新增类似 Antigravity 的 **Artifacts（产物）** 标签页，自动聚合当前任务产出、修改及消息中引用的 Markdown 文档与图片文件，支持按类型筛选、Markdown 渲染预览与图片缩放查看。

## 负责范围（严格隔离）

**可修改文件**：
- 契约层（v1.12 最小兼容追加，仅限 `FileReadResult`）：
  - `crates/braid-protocol/src/ipc.rs`（**仅在 `FileReadResult` 末尾追加可选 `data_base64` 与 `mime_type`，严禁修改 `Task` / `TaskPatch` 或新增其他类型**）
  - `packages/protocol-ts/src/generated/FileReadResult.ts`（运行 `pnpm gen:types` 同步）
  - `docs/contracts/CHANGELOG.md`（登记 `FileReadResult` 图片预览可选字段）
- 后端小图读取：
  - `crates/braid-core/src/diff.rs`（仅扩展 `file_read`：对常见图片扩展名 `.png`/`.jpg`/`.jpeg`/`.gif`/`.webp`/`.bmp`/`.svg` 且体积 ≤ 10 MiB 返回 `data_base64` 与 `mime_type`，使用内置零依赖 Base64 编码并附带单测）
  - `crates/braid-core/src/ssh.rs`（如有构造 `FileReadResult` 字面量，补 `data_base64: None, mime_type: None` 或支持远端小图读取）
- 前端产物面板与右面板接入：
  - `apps/desktop/src/features/artifacts/**`（新建 `ArtifactsPanel.tsx`、`artifacts.ts`、`artifacts.css`、`artifacts.test.tsx`，更新 `index.ts`）
  - `apps/desktop/src/stores/ui.ts`（仅在 `RightTab` 联合类型中追加 `"artifacts"`）
  - `apps/desktop/src/app/AppShell.tsx`（仅在 `rightTabs` / `rightContent` 中追加 `"artifacts"`，**不要改动 `terminal` 逻辑**）
  - `apps/desktop/src/lib/ipc/mock.ts`（仅在 `fileRead` 中为 `.png`/`.svg` 等图片示例路径返回 `dataBase64` + `mimeType`，便于纯前端 Mock 预览与截图，**不要改动 `terminal*` 或任务/转交命令**）

**与 WP-41 / WP-42 的严格隔离红线（严禁修改）**：
- 严禁修改根 `Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`、`apps/desktop/src-tauri/**`；
- 严禁修改 `crates/braid-pty/**`、`crates/braid-store/**`、`crates/braid-core/src/{session.rs, core.rs, handoff.rs}`；
- 严禁修改 `crates/braid-protocol/src/entities.rs`、`apps/desktop/src/lib/ipc/{types.ts, tauri.ts}`；
- 严禁修改 `apps/desktop/src/features/{terminal/**, handoff/**, conversation/**}`；
- 严禁修改 `docs/STATUS.md`。

## 交付物与设计要求

### 1. 后端小图读取增强（`crates/braid-core/src/diff.rs`）

- 在 `FileReadResult` 末尾追加兼容字段：
  ```rust
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional = nullable)]
  pub data_base64: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional = nullable)]
  pub mime_type: Option<String>,
  ```
- `DiffService::file_read`：
  - 既有文本文件逻辑保持完全不变（`data_base64: None`, `mime_type: None`）；
  - 当识别为图片文件（`.png` → `image/png`、`.jpg`/`.jpeg` → `image/jpeg`、`.gif` → `image/gif`、`.webp` → `image/webp`、`.bmp` → `image/bmp`、`.svg` → `image/svg+xml`）且文件体积 ≤ 10 MiB（`10 * 1024 * 1024`）时，读取原始字节并用轻量零依赖 Base64 编码返回 `data_base64` 与 `mime_type`（SVG 仍可同时返回 `text`）；超过 10 MiB 时仅返回 `binary: true, size` 不加载大文件防 OOM。
  - 保持现有 `resolve_task_path` 路径逃逸安全校验不变，兼容空格、中文与 Windows 8.3 短路径。

### 2. 产物聚合算法（`apps/desktop/src/features/artifacts/artifacts.ts`，纯函数可单测）

从以下三个来源自动收集并按规范化路径去重当前任务的产物清单：
1. **任务代码改动（`api.diffTask(task.id)`）**：所有新增/修改的 Markdown 文档（`.md` / `.mdx`）与图片文件（`.png`/`.jpg`/`.jpeg`/`.gif`/`.webp`/`.bmp`/`.svg`），标记来源为「任务改动」并保留增删状态；
2. **Agent 消息与工具引用（`useTranscript(task.id)`）**：
   - Agent 回复中引用的 Markdown 链接/本地路径（如 `[report.md](...)`、`![img](...)`、`docs/handoff/WP-xx.md`、`docs/handoff/assets/*.png`）；
   - 工具调用（`FileDiff`、`locations`）触及的 `.md` 与图片文件；
   - 用户消息中直接附带的 `ContentBlock::Image`（内联图片直接可用，标注「对话图片」）与引用的 `.md`/图片 `FileRef`。
3. 按类型（`markdown` / `image`）分类，支持按最近出现/路径排序，区分「全部 / 文档 / 图片」筛选标签，并显示清晰文件名、相对目录、类型图标与来源标记。

### 3. 产物面板界面与预览（`ArtifactsPanel.tsx` & `artifacts.css`）

- 布局清晰克制，全部采用 `styles/tokens.css` 语义色，兼容深浅主题与窄右面板（320px–520px）：
  - 顶部栏：筛选标签（全部 / 文档 / 图片）+ 刷新按钮 + 产物计数；
  - 列表模式 / 预览模式平滑切换（或上下分栏 / 点选进入详情带返回按钮，保证 380px 默认右面板宽度下阅读体验舒适不拥挤！）；
  - **Markdown 预览**：直接复用 `apps/desktop/src/components/markdown` 的 `<Markdown>` 渲染器，顶部附带「复制路径」「在 Files 中打开」「查看原始源码 / 渲染视图切换」操作；
  - **图片预览**：渲染 `data:${mimeType};base64,${dataBase64}`（或内联消息图片），支持缩放工具条（缩小、放大、适应窗口、1:1 原始比例）及全屏大图灯箱弹窗（`Dialog`）；超大图片（> 10 MiB）显示文件大小与友好降级提示；
  - 监听 `task.lastEventSeq` 与 `task.diffStats` 变化自动节流刷新产物列表；无产物时展示清晰的空态说明。
- 在 `AppShell.tsx` 中将右面板选项卡更新为包含 `artifacts`（并确保与 `RightTab` 联合类型同步）。

## 验收标准

- [ ] Rust 单元测试验证 `file_read` 对 `.png`/`.jpg`/`.svg` 小图正确返回 `mime_type` 与合法 `data_base64`，对超过 10 MiB 图片安全跳过不 OOM，对普通文本与目录/越界路径保持原有行为。
- [ ] 前端单元测试覆盖产物聚合去重（diff 改动 + Agent Markdown/图片引用 + 工具位置 + 内联图片）、类型筛选、Markdown 渲染预览与源码切换、图片缩放与灯箱、空态与错误态。
- [ ] 右面板显示 `Artifacts` 选项卡，点选任务生成的 Markdown 文档与图片均可流畅预览。
- [ ] `pnpm check` 全绿（Biome、TypeScript、Vitest、protocol-ts、cargo fmt、cargo clippy -D warnings、cargo test --workspace、`pnpm build --debug`）。
- [ ] 保存至少 3 张验收截图到 `docs/handoff/assets/wp43-*.png`（产物列表视图、Markdown 文档渲染预览、图片缩放/灯箱预览）。
- [ ] 交接文档 `docs/handoff/WP-43.md` 完整记录验收证据与改动清单。

## 交接

`docs/handoff/WP-43.md`。
