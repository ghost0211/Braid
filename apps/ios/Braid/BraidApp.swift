import SwiftUI

@main
struct BraidApp: App {
    @State private var account = Account()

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

struct Dashboard: View {
    @Environment(Account.self) private var account
    @Environment(\.scenePhase) private var phase
    @Bindable var workspace: Workspace
    @State private var search = ""
    @State private var creating = false
    @State private var leaving = false
    @State private var inbox = false

    private struct Subscription: Equatable {
        let id: String?
        let active: Bool
        let generation: Int
    }

    private var filtered: [Session] {
        workspace.sessions.filter {
            search.isEmpty || [$0.title, $0.provider, $0.lastActivity ?? "", projectName($0)]
                .contains { $0.localizedCaseInsensitiveContains(search) }
        }
    }

    private func projectName(_ session: Session) -> String {
        guard let project = workspace.projects.first(where: { $0.id == session.workspaceId }) else { return "无项目" }
        return project.sshHostId.map { "\(project.name) · SSH \($0)" } ?? project.name
    }

    var body: some View {
        NavigationSplitView {
            List(selection: $workspace.selected) {
                Section {
                    ForEach(filtered) { session in
                        NavigationLink(value: session.id) {
                            SessionRow(session: session, project: projectName(session))
                        }
                    }
                } header: {
                    HStack {
                        Image(systemName: workspace.api == nil ? "play.square" : "desktopcomputer")
                        Text(workspace.host).lineLimit(1)
                        Spacer()
                        if workspace.api != nil {
                            Text(workspace.online ? "已连接" : "连接中…")
                                .foregroundStyle(workspace.online ? Color.green : .secondary)
                        }
                    }.textCase(nil)
                }
            }
            .overlay {
                if filtered.isEmpty {
                    if !search.isEmpty { ContentUnavailableView.search(text: search) }
                    else if workspace.api != nil && !workspace.online && workspace.syncError == nil { ProgressView() }
                    else { ContentUnavailableView("暂无任务", systemImage: "bubble.left.and.bubble.right") }
                }
            }
            .searchable(text: $search, prompt: "搜索任务、项目或 Agent")
            .refreshable { workspace.generation += 1 }
            .navigationTitle("任务")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Menu {
                        Text(workspace.host)
                        if let api = workspace.api {
                            Text(api.base.absoluteString)
                            Button("重新连接") { workspace.generation += 1 }
                            Button("解除配对", role: .destructive) { leaving = true }
                        } else {
                            Button("退出演示") { account.leave(workspace) }
                        }
                    } label: { Label("连接设置", systemImage: "gearshape") }
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button { inbox = true } label: {
                        Label("待审批 \(workspace.approvals.count)", systemImage: workspace.approvals.isEmpty
                              ? "tray" : "tray.full.fill")
                            .foregroundStyle(workspace.approvals.isEmpty ? Color.secondary : .orange)
                    }
                    Button { creating = true } label: { Label("新建任务", systemImage: "square.and.pencil") }
                }
            }
            .confirmationDialog("解除配对后，需要新的配对码才能连接。", isPresented: $leaving, titleVisibility: .visible) {
                Button("撤销设备并退出", role: .destructive) {
                    Task {
                        if await workspace.perform({ try await workspace.api?.post(["devices", "self", "revoke"]) }) {
                            account.leave(workspace)
                        }
                    }
                }
                Button("仅清除本机配对", role: .destructive) { account.leave(workspace) }
            }
        } detail: {
            if let session = workspace.sessions.first(where: { $0.id == workspace.selected }) {
                Conversation(workspace: workspace, session: session).id(session.id)
            } else {
                ContentUnavailableView("选择一个任务", systemImage: "text.bubble")
            }
        }
        .safeAreaInset(edge: .bottom) {
            if let error = workspace.syncError {
                Button { workspace.generation += 1 } label: {
                    Label(error + "  ·  点按重试", systemImage: "wifi.exclamationmark")
                        .font(.footnote).padding(10).frame(maxWidth: .infinity).background(.bar)
                }
            }
        }
        .sheet(isPresented: $creating) { NewSessionView(workspace: workspace) }
        .sheet(isPresented: $inbox) {
            NavigationStack {
                List(workspace.approvals) { item in
                    ApprovalView(workspace: workspace, item: item)
                }
                .overlay {
                    if workspace.approvals.isEmpty { ContentUnavailableView("没有待审批项", systemImage: "checkmark.circle") }
                }
                .navigationTitle("待审批")
                .toolbar { Button("完成") { inbox = false } }
            }.workspaceErrors(workspace)
        }
        .workspaceErrors(workspace)
        .task(id: Subscription(id: workspace.selected, active: phase == .active, generation: workspace.generation)) {
            if phase == .active { await workspace.monitor() }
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

struct SessionRow: View {
    let session: Session
    let project: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(session.title).font(.headline).lineLimit(1)
                Spacer()
                Text(Date(timeIntervalSince1970: Double(session.updatedAt) / 1000), style: .relative)
                    .foregroundStyle(.secondary).font(.caption)
            }
            if let activity = session.lastActivity, !activity.isEmpty {
                Text(activity).lineLimit(2).foregroundStyle(.secondary).font(.subheadline)
            }
            HStack {
                Label(session.state.label, systemImage: session.state.symbol)
                    .labelStyle(.titleAndIcon).foregroundStyle(statusColor).fixedSize()
                Text(project + " · " + session.provider).foregroundStyle(.secondary).lineLimit(1)
                if session.approvalPolicy == "fullAuto" { Text("全自动").foregroundStyle(.red) }
            }.font(.caption)
        }.padding(.vertical, 5)
    }

    private var statusColor: Color {
        switch session.status {
        case "failed": .red
        case "awaitingApproval": .orange
        default: session.busy || session.unread ? .indigo : .secondary
        }
    }
}
