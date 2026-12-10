# WP-81 会话切换滚动落位根治与 SSH 远程项目新建目录

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.2.1 体验打磨 |
| 类型 | 前端滚动状态机 + 轻量全栈（SSH 远端建目录） |
| 依赖 | `main`（已合入 WP-80） |
| 契约变更 | **兼容追加 `v1.20`**（仅追加 1 个 IPC 命令 `ssh_create_dir`，零 DTO 变更、零 SQLite 迁移） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖，图标直接使用已有 `lucide-react` 的 `FolderPlus`） |
| 分支 | `wp/81-conversation-scroll-restore` |
| Worktree | `d:\proj\Braid-wp81` |

## 背景与目标

本工作包一并收口 `v0.2.0` 实机使用中的两项高频痛点：

1. **Part A — 切换会话与源会话同步的滚动落位根治**：
   - 用户从短会话（如 WP-80 任务会话）切换回一个包含百余轮历史且刚产出新回复的长会话（如导入的 Antigravity 会话）时，未点击任何时间轴小圆点或滚动条，界面却落位在历史中部（例如昨天的某轮对话），时间轴同步展开历史分组，右下角同时浮出 `↓ 99+ 条新内容`。
   - 经对 `ConversationView.tsx`（2160–2317 行）、`ConversationHeader.tsx`（66–89、202–234 行）与 `stores/transcript.ts`（769–946 行）逐行排查，确认存在 **4 条相互叠加的直接根因**：
     1. **恢复帧被提前清空与中途取消（`ConversationView.tsx:2182-2190`）**：`useLayoutEffect` 在调度 `requestAnimationFrame` 前就同步置空 `restoreRef.current = null`；增量拉取触发依赖变化后 cleanup 取消了 `rAF`，下一次执行时 `restoreRef.current` 已为 `null`，导致滚底恢复丢失、容器沿用上一个短会话残留的 `scrollTop`。
     2. **`handleScroll` 在切任务恢复期与内容增长期误判退出跟随（`ConversationView.tsx:2260-2303`）**：多任务复用同一 `<div ref={scrollRef}>` 但切换时未重置 `lastScrollTopRef` 且未屏蔽恢复期浏览器自动 clamp 触发的 `scroll` 事件；在 `followingRef.current === true` 且未上滚（`delta >= -1`）时，仅因内容增长导致 `distance > FOLLOW_THRESHOLD_PX` 也会误把 `nextFollowing` 置为 `false` 并写入 `taskScrollPositions`。
     3. **长会话单帧估高沉底不足且跟随态未禁用虚拟测量回拉**：`rowEstimate` 对 Agent 消息估高偏小（`56px`），单帧设 `scrollTop = scrollHeight` 无法落到真实底部，且 TanStack Virtual 测量上方行高微缩时的 `shouldAdjustScrollPositionOnItemSizeChange` 会把 `scrollTop` 反向拉回触发退出跟随。
     4. **`useTranscriptStore.resetTask` 非原子先清空再分页写入（`stores/transcript.ts:939-946`）**：`ConversationHeader` 切回外部导入会话超 30 秒冷却期后触发 `taskSyncExternal → resetTask`，先清空为 `emptyState` 闪骨架屏并将 `scrollTop` 归零，随后每 1000 条分页渲染；若在第 1 页（`lastSeq = 1000`，恰好停在昨天）误退出跟随，则 `unseenBaseRef` 被锁死在 `1000`，后续分页加载完毕后就会停在昨天并显示 `↓ 99+ 条新内容`。
2. **Part B — 创建 SSH 远程项目时支持新建远端目录**：
   - 当前「添加 SSH 远程项目」弹窗（`RemoteWorkspaceDialog.tsx`）仅能输入已有路径或浏览并选择已有目录，若目标项目尚未在远端主机建文件夹，用户必须切去终端手动 `mkdir`。
   - 新增安全的远端建目录能力（后端 `ssh_create_dir` + 前端弹窗「新建目录」内联交互）：支持在当前远端父目录下直接输入目录名（也支持相对多级子路径如 `team/my-app`）一键创建并自动切入该新目录，创建完成后可直接点击「添加项目」完成绑定。

## 负责范围

### Part A（滚动落位与原子重载）
- `apps/desktop/src/features/conversation/ConversationView.tsx`
- `apps/desktop/src/stores/transcript.ts`
- `apps/desktop/src/features/conversation/ConversationView.test.tsx`
- `apps/desktop/src/stores/transcript.test.ts`

### Part B（SSH 远程新建目录，兼容追加契约 `v1.20`）
- 契约与文档：`docs/contracts/CHANGELOG.md`（追加 `v1.20` 说明）
- Rust 后端：
  - `crates/braid-git/src/ssh.rs`（新增 `Ssh::create_dir` 与单测）
  - `crates/braid-core/src/core.rs`（新增 `BraidCore::ssh_create_dir`）
  - `crates/braid-core/tests/ssh_remote_integration.rs`（补充假 SSH 远端建目录与非法路径拒绝集成测）
  - `apps/desktop/src-tauri/src/commands/ssh.rs`、`apps/desktop/src-tauri/src/commands/mod.rs`（注册 `ssh_create_dir` 命令）
- 前端 IPC、弹窗、样式与双语词条：
  - `apps/desktop/src/lib/ipc/types.ts`、`apps/desktop/src/lib/ipc/tauri.ts`、`apps/desktop/src/lib/ipc/mock.ts`（追加 `sshCreateDir`）
  - `apps/desktop/src/features/sidebar/RemoteWorkspaceDialog.tsx`
  - `apps/desktop/src/features/settings/settings.css`（`.ssh-path-actions`、`.ssh-new-dir-bar` 等样式，仅用 `tokens.css` 已有 token）
  - `apps/desktop/src/i18n/zh-CN.ts`、`apps/desktop/src/i18n/en.ts`
  - 新增 `apps/desktop/src/features/sidebar/RemoteWorkspaceDialog.test.tsx`（或并入既有 sidebar 测试）

### 红线（不得修改）
- 零 SQLite 迁移、零修改或删除既有契约字段/命令语义；`v1.20` 仅兼容追加 `ssh_create_dir`；
- 严禁修改 `capabilities/main.json`、`apps/desktop/src/styles/tokens.css` 与 `docs/STATUS.md`；零新增 npm / Cargo 依赖；
- 必须完整保留 WP-78 的「小幅手动上滚立即退出跟随且 ResizeObserver 不回弹」以及 WP-62 Codex 编辑重发等全部既有测试零回归；
- 严格通过 `apps/desktop/src/i18n/i18n.test.ts` 全部静态门禁与 `a11y.test.tsx`；
- Rust 常规测试不得依赖真实外部 SSH 主机（沿用 `crates/braid-core/tests/ssh_remote_integration.rs` 的本地假 SSH 测试桩）；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### Part A-1：`useTranscriptStore.resetTask` 原子离屏重建（`apps/desktop/src/stores/transcript.ts`）

1. 当 `resetTask(taskId)` 被调用时：
   - 保留 `generations` 递增防旧请求覆盖与清理既有 `inflight` / `queuedCatchUp` 的机制；
   - 若当前 `tasks[taskId]` **已有历史条目**（`existing.items.length > 0`）：**不要先清空成 `emptyState` 闪骨架屏**，而是在离屏新建局部 `TranscriptState` 完整循环拉完所有 `api.taskEvents(taskId, cursor, PAGE_SIZE)` 分页，确认仍是当前 generation 后，**单次原子 `set(...)`** 替换为 `{ ...rebuilt, loading: false, ready: true, error: null }`；
   - 若期间有实时 `onTaskEvent` 推送到该 `taskId`（或标记了 `queuedCatchUp`），在原子替换完成后自动从新 `lastSeq` 执行增量 `loadTask(..., false)` 追平，确保实时流零丢失；
   - 若当前 `tasks[taskId]` 原本为空（`items.length === 0`），保持原有首次加载骨架态行为；
   - 若离屏重载抛错：对原本为空的任务写入 `error`；对原本已有内容的任务保持原有内容可读（不抹空 `items` 导致滚动归零），并允许后续 `retry`。

### Part A-2：`ConversationView` 稳健的任务切换恢复与滚动状态机（`apps/desktop/src/features/conversation/ConversationView.tsx`）

1. **恢复帧守卫（`restoreRef` + `restoreFrameRef`）**：
   - 新增 `restoreFrameRef = useRef<number | null>(null)`，切换 `activeTaskId` 时立即取消上一任务的 `restoreFrameRef` 与 `jumpFrame`，并重置 `lastScrollTopRef.current = 0`。
   - **禁止在 `requestAnimationFrame` 执行前清空 `restoreRef.current`**：仅在恢复落地完成后才清空 `restoreRef.current = null` 与 `restoreFrameRef.current = null`；若依赖变化触发 cleanup 取消 `rAF`，下一次 `useLayoutEffect` 仍会看到 `restoreRef.current` 并重新调度，绝不吞掉恢复。
   - **两帧稳定沉底**：`pending.following === true` 时，先调用 `virtualizer.scrollToIndex(rows.length - 1, { align: "end" })` + `element.scrollTop = element.scrollHeight`，下一帧在 TanStack Virtual 测量完底部行后再补一次 `element.scrollTop = element.scrollHeight`，同步更新 `lastScrollTopRef.current = element.scrollTop`、`unseenBaseRef.current = transcript?.lastSeq ?? 0` 并写入 `taskScrollPositions`，最后释放恢复守卫；`pending.following === false` 时等待 `transcript.ready` 落地至 `pending.top` 并同样在两帧结算后同步 `lastScrollTopRef`。
   - **用户即时接管**：在 `scrollRef` 上监听真实用户滚动意图（`wheel`、`touchstart`、`pointerdown` 与 `ArrowUp`/`PageUp`/`Home` 键）：用户在两帧恢复窗口内主动操作时立刻取消 `restoreFrameRef` 并清空 `restoreRef`，第一时间交还控制权。
2. **修复 `handleScroll` 误判退出跟随**：
   - 开头增加守卫：`if (!element || jumpFrame.current !== null || restoreRef.current !== null || restoreFrameRef.current !== null) return;`。
   - 精准区分当前已在跟随态 vs 非跟随态：
     - `followingRef.current === true`：**仅当发生真实向上滚动（`delta < -1 && distance > 4`）才退出跟随**；若 `delta >= -1`，即使内容增长导致 `distance > FOLLOW_THRESHOLD_PX` 也保持 `nextFollowing = true`。
     - `followingRef.current === false`：仅当向下滚回底部阈值内（`delta >= 0 && distance <= FOLLOW_THRESHOLD_PX`）重新进入跟随，否则保持 `false`。
   - `updateAfterResize` 贴底分支同步刷新 `unseenBaseRef.current = transcript?.lastSeq ?? 0`。
3. **禁止 TanStack Virtual 在跟随态反向拉回 `scrollTop`**：
   - 使用 `virtualizer.shouldAdjustScrollPositionOnItemSizeChange`：当 `followingRef.current` 为 `true`（或正在执行底部恢复）时返回 `false`，避免上方行测量微缩拉回 `scrollTop` 误退出跟随；当 `followingRef.current` 为 `false`（阅读历史）时返回 `true` 维持阅读锚点稳定。
4. **`scrollToBottom` 同步采用稳健两帧沉底**：
   - 点击「回到底部 / N 条新内容」时同样调用 `virtualizer.scrollToIndex(rows.length - 1, { align: "end" })` + 两帧 `element.scrollTop = element.scrollHeight`（可被用户滚动打断），确保百轮长会话一次精准贴底。

### Part B：SSH 远程项目新建目录（契约 `v1.20`）

1. **契约兼容追加（`v1.20`）**：
   - 在 `docs/contracts/CHANGELOG.md` 末尾记录 `v1.20 · WP-81（兼容追加）`：新增 IPC 命令 `ssh_create_dir(sshHostId: string, remotePath: string) -> string`（TS 方法名 `sshCreateDir`，返回创建并规范化后的远端 POSIX 绝对路径）。
   - 同步更新 `apps/desktop/src/lib/ipc/types.ts`、`tauri.ts` 与 `mock.ts`（mock 维护内存远端目录集合：新建成功后立即在后续 `sshListDir` 与 `workspaceAddRemote` 中可见，重复路径或非法路径按与后端一致的语义抛错）。
2. **Rust 安全实现（`crates/braid-git/src/ssh.rs`、`crates/braid-core/src/core.rs`、`apps/desktop/src-tauri/src/commands/ssh.rs`）**：
   - `Ssh::create_dir(&self, path: &str) -> Result<String, SshError>`：
     - 严格校验 `path`：必须满足 `valid_absolute_path(path)`、非裸根 `/`、无控制字符、且任意路径段不得为 `.`、`..`、`.ssh` 或 `.git`（大小写不敏感）。
     - 通过静态 POSIX 脚本与 `posix_quote` 位置参数 `"$1"` 执行：
       - 若路径落入受保护目录（`.ssh` / `.git`）退出码 `45` → `SshError::Invalid("不能在受保护目录（.ssh / .git）内创建远端目录。")`；
       - 若路径已存在且为目录退出码 `46` → `SshError::Invalid("该远端目录已存在。")`；
       - 若路径已存在且为非目录文件退出码 `47` → `SshError::Invalid("该路径已存在同名文件，无法创建目录。")`；
       - 执行 `mkdir -p -- "$1"` 失败退出码 `48` → 返回带远端 stderr 摘要的 `SshError::Failed(...)`（如权限不足）；
       - 创建成功后 `cd -P "$1"` 再次校验真实物理路径 `$PWD` 不落入 `.ssh`/`.git` 并以 NUL 结尾输出规范绝对路径。
   - `BraidCore::ssh_create_dir(&self, host_id: &str, path: &str) -> Result<String>` 调用 `ssh_for_host(&self.store, host_id).await?.create_dir(path).await.map_err(crate::ssh::map_ssh_error)`。
   - 在 `apps/desktop/src-tauri/src/commands/ssh.rs` 新增 `#[tauri::command] pub(super) async fn ssh_create_dir(...)` 并在 `commands/mod.rs` 注册。
3. **弹窗「新建目录」交互（`RemoteWorkspaceDialog.tsx`、`settings.css`、双语 `i18n`）**：
   - 在「远端目录」行的操作区提供「浏览目录」与「新建目录」（`FolderPlus` 图标，14px，`aria-hidden="true"`）两个紧凑按钮，不换行不裁切；当 `host` 未选中、处于提交/浏览/创建中、或当前未填写以 `/` 开头的有效父路径时禁用或给出清晰内联提示。
   - 点击「新建目录」展开轻量内联创建栏（紧贴远端目录输入下方、目录列表上方）：
     - 展示当前父目录上下文（如 `在 /home/chentao/projects 下新建目录`），输入框 `autoFocus`；
     - 支持输入单个目录名（如 `my-new-app`）或相对子路径（如 `services/api`），前端校验空值、`/` 开头、`.`/`..` 段、控制字符及 `.ssh`/`.git`；
     - 内联栏内按 `Enter` 仅触发建目录（**严禁冒泡提交外层「添加项目」表单**），按 `Esc` 收起内联栏（不误关整个弹窗）；「创建」和「取消」按钮均为 `type="button"`。
   - 创建成功后：
     - 自动把「远端目录」更新为后端返回的规范绝对路径（如 `/home/chentao/projects/my-new-app`）；
     - 关闭内联创建栏并刷新该新目录的列表视图（可见「.. 上级目录」与空目录提示，用户随时可一步点击「添加项目」，也可继续创建子目录）；
     - 若失败（如目录已存在、权限不足、同名文件），保留内联栏与已输入内容，在内联错误区清晰展示报错，便于用户直接改名重试。
   - 切换 SSH 主机或手工编辑 `远端目录` 时，同步收起内联创建栏或实时更新父路径上下文，清理过期错误提示。
   - 新增中英文词条全部落入 `zh-CN.ts` / `en.ts`，零硬编码中文，完整通过 `i18n.test.ts` 与 `a11y.test.tsx`。

## 验收标准

1. **Part A Vitest 回归单测（`ConversationView.test.tsx` & `transcript.test.ts`）**：
   - 长↔短会话互切 + 后台新回复：切回长会话（模拟切换瞬间 `scroll` clamp、依赖变化取消首帧 `rAF` 以及虚拟列表高度增长）后仍处于 `following = true`、稳落最新底部、绝不出现「回到底部 / 条新内容」按钮；
   - 跟随态内容突增 / 虚拟行高重测（`delta >= 0` 且 `distance > 80px`）不退出跟随；
   - 原有 WP-78 小幅上滚防回弹用例与主动历史位置记忆（切走再切回仍停在原历史位置）均 100% 通过；
   - `resetTask` 对已有内容任务多页重载期间不闪空、不暴露仅第 1 页半截状态，全部拉完后原子替换且期间到达的 live 事件自动追平；空任务重载与 WP-62 Codex 编辑重发零回归。
2. **Part B Rust + 前端单测**：
   - `crates/braid-git/src/ssh.rs` 单测：覆盖 `create_dir` 路径合法性校验（拒绝相对路径、`..`、`/`、`.ssh`、`.git`、控制字符）与命令脚本参数构造；
   - `crates/braid-core/tests/ssh_remote_integration.rs` 集成测：通过本地假 SSH 桩验证真实创建新目录并返回规范路径、已存在目录/同名文件/受保护路径返回清晰错误、随后可立即调用 `workspace_add_remote` 绑定该新建目录；
   - `RemoteWorkspaceDialog.test.tsx`：验证展开「新建目录」内联栏、非法目录名拦截、按 `Enter` 仅建目录不误提交外层表单、建目录成功后自动切入新路径并刷新列表、可立即点击「添加项目」完成绑定、以及后端报错（目录已存在/权限不足）内联提示与英文态词条切换。
3. **Edge 实机交互验证截图与全量门禁**：
   - 在 `pnpm dev:web` 下使用 Edge 抓取至少 3 张验证截图保存至 `docs/handoff/assets/wp81-*.png`：
     1. 从短会话切回 200+ 条消息的长会话（mock `long`）稳落最底部且无误报「回到底部 / 条新内容」；
     2. 「添加 SSH 远程项目」弹窗中展开「新建目录」内联栏的效果；
     3. 新建目录成功后自动切入新目录路径并展示空目录列表的效果（深色或浅色主题清晰无裁切）。
   - 运行 `pnpm check` 全绿，撰写 `docs/handoff/WP-81.md`。
