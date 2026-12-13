# Braid for iOS

原生 SwiftUI 客户端，支持 iOS / iPadOS 17 及以上版本。任务、工作目录、Agent 进程和登录信息保留在电脑端。iOS 端只保存配对信息，工作区数据和草稿仅保留在内存中。

## 运行

1. 用 Xcode 打开 `Braid.xcodeproj`，选择 `Braid` 方案和 iPhone 或 iPad 模拟器，按 ⌘R。工程已生成，无需安装第三方库。真机调试需配置签名团队和可用的 Bundle ID。
2. 点「体验离线演示」即可查看示例会话、模拟审批、新建和续聊。演示不会连接真实 Agent，退出后清空演示数据。
3. 使用真实网关时，在桌面端「设置 → 远控与移动端」启用远控服务，点「配对新设备」。推荐让两台设备连接同一 Tailscale 网络。在 iPhone 上点「扫码添加」并允许使用相机，对准电脑的二维码。也可用「从相册识别」选择一张二维码截图，或手动输入地址和一次性配对码。核对地址后点「确认配对」。如扫描器不可用，请检查相机权限。
4. 通过任务列表左上角的设置菜单管理连接。「撤销设备并退出」会同时撤销网关授权。「仅清除本机配对」只删除本机钥匙串记录，仍需在电脑端撤销设备。

支持 HTTPS 和 Tailscale IPv4 地址（100.64.0.0/10）上的 HTTP，也允许本机回环地址 127.0.0.1 用于开发。桌面端显式启用局域网访问后，客户端也能识别私有 IPv4 地址。局域网 HTTP 连接需要额外确认，会明文传输配对码、设备令牌和会话内容。不要把带有配对码的链接发给他人。

## 开发与验证

源代码、模型和连接管理位于 `Braid/`。修改工程配置或增删源文件时，同步更新 `project.yml`，在此目录运行 `xcodegen generate` 并提交生成的工程。本次使用 XcodeGen 2.46.0。

用 ⌘U 运行测试，或从此目录执行以下命令，将目标替换成本机已有的模拟器。

```sh
xcodebuild -project Braid.xcodeproj -scheme Braid \
  -destination 'platform=iOS Simulator,name=iPhone 18 Pro' \
  -parallel-testing-enabled NO test
```

测试使用模拟 HTTP 响应、本机回环 WebSocket、独立钥匙串测试项和离线演示。真实网关验收还需检查前后台恢复、桌面撤销、SSH 项目、真机扫码和长会话增量更新。

网关协议见 [remote-gateway-v1](../../docs/contracts/remote-gateway-v1.md)。首版仅处理文字会话和权限审批。问卷、文件差异、图片、模型切换和后台通知尚未接入。
