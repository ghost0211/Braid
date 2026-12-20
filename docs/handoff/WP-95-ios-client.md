# WP-95 原生 iOS 客户端首版交接

| 项 | 值 |
|---|---|
| 工作包 | [WP-95](../tasks/WP-95-ios-client.md) |
| 分支 | `wp/95-ios-client`，基线 `135dc79` |
| 完成日期 | 2026-12-13 |
| 状态 | 已完成 Build 4 模拟器验证，待桌面联调和完整仓库检查 |

## 完成内容

新增 iPhone / iPad 共用的 SwiftUI 客户端和共享 Xcode 方案。Build 2 支持 App 内扫码、从相册识别二维码、系统相机打开配对链接、手动配对、钥匙串恢复与撤销。支持按标题、项目和 Agent 搜索任务，切换会话保留内存草稿，按项目主机选择 Agent，新建任务默认询问审批。支持文本续聊、停止、审批收件箱和离线演示。

Build 4 增加项目分组、主机标签、按项目新建、状态筛选、置顶、改名、归档与删除。设置提供三种主题与过程密度、字号、消息时间、连接诊断、Agent 状态和实时事件通知。会话默认折叠过程，支持 Markdown、代码复制、问卷、图片、文件改动、计划、上下文占用、模型与思考强度。新建任务支持 Git 工作树和基准分支选择，全自动策略需单独确认。

## 验收证据

| 标准 | 结果 | 证据 |
|---|---|---|
| 构建与启动 | 通过 | Xcode 27.2，iPhone 18 Pro 和 iPad mini 模拟器各通过 19 个单元测试、1 个界面测试，`Braid` 方案。命令见 [iOS README](../../apps/ios/README.md) |
| 扫码与相册识别 | 模拟测试通过 | `PairingScannerTests` 覆盖与桌面端同格式的二维码图片解码、配对表单填充、拒绝无效内容和私有 IPv4 明文连接额外确认。界面测试验证扫码入口、相机不可用提示及关闭 |
| Release IPA | 通过 | arm64、iOS 17+、版本 0.4.0 (4)，确认相机权限说明、压缩包完整性和解包后的临时签名 |
| 配对、鉴权与撤销 | 模拟测试通过 | `GatewayTests` 校验配对请求、Keychain 写入读取删除、地址校验、Bearer 头、401 和消息编码 |
| 分页与实时事件 | 模拟测试通过 | `testCatchUpAndDuplicateWebSocketFrame`、`testNonAdvancingPageAndRevocation`、`testLoopbackHandshakeAndSubscription`，含本机回环握手、订阅和收帧 |
| 任务、审批和离线演示 | 通过 | `testDemoWorkflow` 覆盖审批、新建、发送和切换。`testOfflineConversation` 检查配对页进入演示、选择任务并显示会话，截图保存在测试附件中 |
| 项目与设置 | 模拟测试通过 | `testProjectGroupingAndHostFilter` 覆盖同名项目、空项目、SSH 与自由会话。界面测试切换主题，依次从 SSH 项目和全局入口打开新建页并校验两次的路径 |
| Markdown 与过程 | 通过 | `testMarkdownLayoutAndLinkPolicy`、`testTranscriptCollapsesProcessAcrossPagesAndKeepsErrors` 和界面测试覆盖渲染、默认折叠与手动展开。`testLongTranscriptWithRepeatedPages` 验证 7,500 个事件分页去重 |
| 扩展流程 | 模拟测试通过 | `MobileTests` 覆盖任务管理、问卷选择和脱敏、重复选项消除、图片与新建请求编码。界面测试打开待办、模型和分支选项所在的新建页，查看单文件 Diff |
| 全仓检查 | 部分通过 | `pnpm check` 通过 Biome 和 TypeScript。首次有两个桌面端测试失败，重跑后 354 个测试全部通过。执行 `check:types` 时缺少 Cargo，未执行后续 Rust 与桌面构建步骤 |

## 负责范围外的改动与契约

无。只改 `apps/ios/`、本交接文档和任务卡。桌面端品牌图案复用于 iOS 图标与配对页。未修改 Android、桌面端或网关协议。

## 新增依赖

无第三方运行时、npm 或 Cargo 依赖。已提交生成的 Xcode 工程。更新工程结构可使用 XcodeGen 2.46.0。

## 后续验证与遗留事项

- 网关测试使用固定 HTTP 响应和回环 WebSocket。真实桌面端、Tailscale、LiveContainer 真机摄像头扫码和后台恢复待联调。
- 应用挂起后不提供 Android 式后台常驻和离线推送。返回前台重新订阅并补齐历史。图片、问卷、Diff、模型、工作树与任务管理需对真实网关复验。
- 个人测试 IPA 仅为指定主机配置 HTTP 例外，未将个人地址写入仓库。工程默认保持原有本地网络配置。
- 配置仓库指定的 Rust 工具链后重新执行 `pnpm check`。

## 2026-12-17 上游同步

已同步上游 v0.5.7（ba2d75c）。上游的 WP-95 已分配给桌面端任务，原有交接文档保留在 docs/handoff/WP-95.md。iOS 分支沿用本地任务卡编号，以 ios-client 后缀区分两份文档。iOS 工程与同步前一致，网关新增的 clientId 为可选字段。

验证结果：iOS 源码树与 01e1d8c 一致。除 iOS 工程、任务卡和本交接文档外，其余文件与 origin/main 一致。两次 pnpm check 均通过 Biome 和 TypeScript，桌面端测试均通过 467/468，BranchPicker 用例在模拟工作区有运行中的非 worktree 任务时切换分支失败。未执行后续 Rust 与桌面构建步骤。本次仅同步代码，未修改桌面端或重新打包。

## 2026-12-19 同步 main 至 v0.5.9

合入 `e12da57` 及其上游更新。iOS 工程与合并前的 `57d1f67` 一致。协议 v1.32 追加的子代理类型由 iOS 按字符串读取，可选的父工具标识不影响现有解码。桌面端的子代理卡片未移植到 iOS。

iPhone 18 Pro 模拟器（iOS 27.2）通过 19 项单元测试和 1 项离线会话界面测试。全仓 `pnpm check` 通过，详见 [WP-52 同步记录](WP-52.md)。未重新打包 IPA 或连接真实网关。

## 2026-12-19 重新打包 0.5.9（Build 5）

将 `apps/ios/project.yml` 的版本与桌面端对齐，使用 XcodeGen 2.46.0 同步 `Braid.xcodeproj/project.pbxproj`。Swift 源码和仓库网络配置保持原样。使用 Xcode 的 Release 配置为 iOS 17 及以上 arm64 真机构建，个人 LiveContainer 测试包沿用上一版的单主机 HTTP 例外，仅在本地打包阶段加入。

`Braid-0.5.9-5-arm64.ipa` 的 SHA-256 为 `6d720d70563eb63a306d133bf7814aa8e301ebc77c3fc3f824b58f0ff1c00b16`。压缩包、真机架构、版本、Bundle ID 和解压后的临时签名校验通过。iPhone 18 Pro 模拟器通过 19 项单元测试及 1 项离线界面测试，未在 LiveContainer 真机安装验证。安装包未加入 Git。
