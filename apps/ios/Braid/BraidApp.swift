import SwiftUI

@main
struct BraidApp: App {
    @State private var account = Account()
    @AppStorage("appearance") private var appearance = "跟随系统"

    var body: some Scene {
        WindowGroup {
            Group {
                if let workspace = account.workspace {
                    Dashboard(workspace: workspace)
                        .id(ObjectIdentifier(workspace))
                        .onChange(of: workspace.revoked) {
                            if workspace.revoked { account.leave(workspace, revoked: true) }
                        }
                } else {
                    PairView()
                }
            }
            .environment(account)
            .preferredColorScheme(appearance == "深色" ? .dark : appearance == "浅色" ? .light : nil)
            .tint(.indigo)
            .onOpenURL { account.importLink($0) }
            .alert("连接提示", isPresented: .init(get: { account.problem != nil },
                                              set: { if !$0 { account.problem = nil } })) {
                Button("知道了") { account.problem = nil }
            } message: { Text(account.problem ?? "") }
        }
    }
}

struct PairView: View {
    @Environment(Account.self) private var account
    @State private var device = UIDevice.current.model
    @FocusState private var editing: Bool
    @State private var pendingLAN: Pairing?

    private func connect(_ input: Pairing) {
        let name = device.trimmingCharacters(in: .whitespacesAndNewlines)
        Task { await account.connect(input, device: name) }
    }

    var body: some View {
        @Bindable var account = account
        ScrollView {
            VStack(spacing: 24) {
                VStack(spacing: 8) {
                    Image("Brand").resizable().accessibilityLabel("Braid 标志").frame(width: 88, height: 88)
                    Text("Braid").font(.largeTitle.bold())
                    Text("连接桌面端，随时跟进会话").foregroundStyle(.secondary)
                }
                VStack(alignment: .leading, spacing: 12) {
                    Text("配对桌面端").font(.title3.bold())
                    Text("在电脑的「设置 → 远控与移动端」中点击「配对新设备」，生成二维码。")
                        .font(.subheadline).foregroundStyle(.secondary)
                    PairingActions()
                    GroupBox {
                        VStack(spacing: 14) {
                            TextField("网关地址或配对链接", text: $account.address)
                                .keyboardType(.URL)
                                .onChange(of: account.address) {
                                    if account.address.hasPrefix("braid://"), let link = URL(string: account.address) {
                                        account.importLink(link)
                                    }
                                }
                            Divider()
                            SecureField("一次性配对码", text: $account.code)
                            Divider()
                            HStack {
                                Text("设备名称").foregroundStyle(.secondary).fixedSize()
                                TextField("设备名称", text: $device).multilineTextAlignment(.trailing)
                            }
                        }
                        .textInputAutocapitalization(.never).autocorrectionDisabled().focused($editing)
                    }
                    Text("请核对网关地址。推荐使用 Tailscale 或 HTTPS。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                VStack(spacing: 14) {
                    Button {
                        editing = false
                        do {
                            let input = try Pairing(address: account.address, code: account.code)
                            if input.requiresLANConfirmation { pendingLAN = input }
                            else { connect(input) }
                        } catch { account.problem = error.localizedDescription }
                    } label: {
                        HStack {
                            if account.pairing { ProgressView() }
                            Text(account.pairing ? "正在连接…" : "确认配对").bold()
                        }.frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent).controlSize(.large)
                    .disabled(account.address.isEmpty || account.code.isEmpty ||
                              device.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    Button("体验离线演示") { account.workspace = Workspace(nil) }
                }
            }
            .disabled(account.pairing)
            .padding(.horizontal, 20).padding(.vertical, 24)
            .frame(maxWidth: 500)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .alert("使用未加密的局域网连接？", isPresented: .init(
            get: { pendingLAN != nil }, set: { if !$0 { pendingLAN = nil } }
        ), presenting: pendingLAN) { input in
            Button("取消", role: .cancel) {}
            Button("信任此网络并配对") { connect(input) }
        } message: { input in
            Text("连接 \(input.url.absoluteString) 时，配对码、设备令牌和会话内容将通过 HTTP 明文传输。请仅在可信网络中继续。")
        }
    }
}

extension View {
    func workspaceErrors(_ workspace: Workspace) -> some View {
        alert("操作失败", isPresented: .init(get: { workspace.problem != nil },
                                        set: { if !$0 { workspace.problem = nil } })) {
            Button("知道了") { workspace.problem = nil }
        } message: { Text(workspace.problem ?? "") }
    }
}
