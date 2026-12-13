import SwiftUI
import UserNotifications

enum DetailLevel: String, CaseIterable {
    case compact = "精简"
    case standard = "标准"
    case expanded = "详细"
}

struct SettingsView: View {
    struct Me: Decodable {
        let deviceName, serverVersion, protocolVersion: String
        let capabilities: [String]
    }
    @Environment(Account.self) private var account
    @Environment(\.dismiss) private var dismiss
    @AppStorage("appearance") private var appearance = "跟随系统"
    @AppStorage("density") private var density = DetailLevel.compact.rawValue
    @AppStorage("showTime") private var showTime = true
    @AppStorage("readingSize") private var readingSize = 17
    @AppStorage("notifications") private var notifications = false
    @State private var leaving = false
    @State private var checking = false
    @State private var diagnostic: String?
    @State private var me: Me?
    @State private var denied = false
    let workspace: Workspace

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("主题", selection: $appearance) {
                        ForEach(["跟随系统", "浅色", "深色"], id: \.self) { Text($0) }
                    }.pickerStyle(.segmented)
                    Stepper("会话字号  \(readingSize)", value: $readingSize, in: 14...23)
                    Toggle("显示消息时间", isOn: $showTime)
                } header: { Text("外观") }
                Section {
                    Picker("过程详情", selection: $density) {
                        ForEach(DetailLevel.allCases, id: \.rawValue) { Text($0.rawValue).tag($0.rawValue) }
                    }.pickerStyle(.segmented)
                } header: { Text("会话密度") } footer: {
                    Text("精简会合并相邻的思考、工具和改动。标准逐项折叠，详细默认展开。审批与问卷始终可见。")
                }
                Section("连接") {
                    LabeledContent("主机", value: workspace.host)
                    if let api = workspace.api {
                        LabeledContent("网关", value: api.base.absoluteString).textSelection(.enabled)
                        LabeledContent("实时连接", value: workspace.online ? "已连接" : "未连接")
                        if let me {
                            LabeledContent("本机", value: me.deviceName)
                            LabeledContent("服务端版本", value: me.serverVersion)
                            LabeledContent("协议版本", value: me.protocolVersion)
                        }
                        if let diagnostic { Text(diagnostic).font(.footnote).foregroundStyle(.secondary) }
                        Button { Task { await diagnose(api) } } label: {
                            HStack { Label("连接诊断", systemImage: "waveform.path.ecg"); if checking { ProgressView() } }
                        }.disabled(checking)
                        Button("重新连接") { workspace.generation += 1; dismiss() }
                    } else {
                        Text("离线演示只使用本机示例数据。").foregroundStyle(.secondary)
                    }
                }
                if workspace.api != nil {
                    Section {
                        Toggle("待办和任务完成通知", isOn: Binding(get: { notifications }, set: { enabled in
                            if !enabled { notifications = false; return }
                            Task {
                                let center = UNUserNotificationCenter.current()
                                notifications = (try? await center.requestAuthorization(options: [.alert, .sound])) == true
                                denied = !notifications
                            }
                        }))
                        if denied { Text("请在系统设置中允许通知。").font(.footnote) }
                    } footer: { Text("收到实时事件时通知。iOS 挂起应用后，返回前台会重新同步。") }
                }
                Section("Agent") {
                    ForEach(workspace.providers) { provider in
                        LabeledContent {
                            Text(["ready": "就绪", "checking": "检测中", "notInstalled": "未安装",
                                  "notLoggedIn": "未登录", "error": "异常"][provider.status] ?? provider.status)
                                .foregroundStyle(provider.status == "ready" ? Color.green : .secondary)
                        } label: {
                            Label(provider.displayName, systemImage: provider.id.hasPrefix("ssh:") ? "terminal" : "desktopcomputer")
                        }
                    }
                }
                Section {
                    if workspace.api == nil {
                        Button("退出演示并配对") { account.leave(workspace) }
                    } else {
                        Button("解除配对", role: .destructive) { leaving = true }
                    }
                } footer: {
                    let info = Bundle.main.infoDictionary
                    Text("Braid \(info?["CFBundleShortVersionString"] as? String ?? "") (\(info?["CFBundleVersion"] as? String ?? ""))")
                }
            }
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("完成") { dismiss() } }
            .confirmationDialog("解除配对后需要新的配对码。", isPresented: $leaving, titleVisibility: .visible) {
                Button("撤销设备并退出", role: .destructive) {
                    Task {
                        if await workspace.perform({ try await workspace.api?.post(["devices", "self", "revoke"]) }) {
                            account.leave(workspace)
                        }
                    }
                }
                Button("仅清除本机配对", role: .destructive) { account.leave(workspace) }
            }
            .task { if let api = workspace.api { await diagnose(api) } }
            .workspaceErrors(workspace)
        }
        .preferredColorScheme(appearance == "深色" ? .dark : appearance == "浅色" ? .light : nil)
    }

    private func diagnose(_ api: Gateway) async {
        checking = true
        defer { checking = false }
        let start = Date()
        do {
            let result: Me = try await api.fetch(["me"])
            me = result
            let elapsed = Int(Date().timeIntervalSince(start) * 1000)
            diagnostic = "认证成功 · \(elapsed) ms · \(workspace.projects.count) 个项目 · \(workspace.sessions.count) 个任务"
        } catch GatewayError.revoked { workspace.revoked = true }
        catch { diagnostic = error.localizedDescription }
    }
}

final class TaskNotifications: NSObject, UNUserNotificationCenterDelegate {
    static let shared = TaskNotifications()

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler handler: @escaping (UNNotificationPresentationOptions) -> Void) {
        handler([.banner, .sound])
    }

    static func post(_ message: String) {
        guard UserDefaults.standard.bool(forKey: "notifications") else { return }
        let content = UNMutableNotificationContent()
        content.title = "Braid"
        content.body = message
        content.sound = .default
        let center = UNUserNotificationCenter.current()
        center.delegate = shared
        center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)) { _ in }
    }
}
