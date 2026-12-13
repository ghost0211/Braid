import SwiftUI

struct Conversation: View {
    let workspace: Workspace
    let session: Session
    private var draft: Binding<String> {
        Binding(get: { workspace.drafts[session.id] ?? "" },
                set: { workspace.drafts[session.id] = $0 })
    }
    @State private var follow = true
    @State private var stopping = false

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    ForEach(workspace.transcript?.rows ?? []) { row in
                        switch row.role {
                        case .user:
                            Text(row.text).padding(12).frame(maxWidth: .infinity, alignment: .leading)
                                .background(.indigo.opacity(0.09), in: RoundedRectangle(cornerRadius: 10))
                        case .agent: Text(row.text)
                        case .reasoning:
                            DisclosureGroup("思考过程") { Text(row.text).foregroundStyle(.secondary) }
                        case .activity:
                            Label(row.text, systemImage: "terminal").font(.footnote.monospaced()).foregroundStyle(.secondary)
                        case .error:
                            Label(row.text, systemImage: "exclamationmark.circle").foregroundStyle(.red)
                        }
                    }
                    ForEach(workspace.approvals.filter { $0.taskId == session.id }) { item in
                        ApprovalView(workspace: workspace, item: item)
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }.padding().textSelection(.enabled)
            }
            .conversationAnchors()
            .scrollDismissesKeyboard(.interactively)
            .simultaneousGesture(DragGesture().onChanged { if $0.translation.height > 16 { follow = false } })
            .onChange(of: workspace.transcript?.cursor) {
                if follow { reader.scrollTo("bottom", anchor: .bottom) }
            }
            .overlay(alignment: .bottomTrailing) {
                if !follow {
                    Button { follow = true; reader.scrollTo("bottom", anchor: .bottom) } label: {
                        Label("回到底部", systemImage: "arrow.down").labelStyle(.iconOnly)
                    }.buttonStyle(.bordered).buttonBorderShape(.circle).padding()
                }
            }
        }
        .safeAreaInset(edge: .bottom) { composer }
        .navigationTitle(session.title).navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("停止当前任务？", isPresented: $stopping, titleVisibility: .visible) {
            Button("停止运行", role: .destructive) {
                Task {
                    await workspace.perform {
                        try await workspace.api?.post(["tasks", session.id, "cancel"])
                    }
                }
            }
        }
    }

    private var composer: some View {
        VStack(spacing: 10) {
            HStack {
                Text(session.provider)
                if session.approvalPolicy == "fullAuto" { Text("全自动").foregroundStyle(.red).bold() }
                Spacer()
                Label(session.state.label, systemImage: session.state.symbol)
            }.font(.caption).foregroundStyle(.secondary)
            HStack(alignment: .bottom) {
                TextField("发送消息", text: draft, axis: .vertical)
                    .lineLimit(1...6).textFieldStyle(.roundedBorder)
                if session.busy && workspace.api != nil {
                    Button { stopping = true } label: {
                        Label("停止运行", systemImage: "stop.circle.fill").font(.title)
                    }.tint(.red).disabled(workspace.working)
                } else {
                    Button {
                        let text = draft.wrappedValue
                        Task {
                            follow = true
                            if await workspace.send(text, to: session.id), draft.wrappedValue == text {
                                workspace.drafts.removeValue(forKey: session.id)
                            }
                        }
                    } label: { Label("发送", systemImage: "arrow.up.circle.fill").font(.title) }
                    .disabled(workspace.working || session.busy || draft.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }.labelStyle(.iconOnly).font(.body)
        }.padding().background(.bar)
    }
}

struct ApprovalView: View {
    let workspace: Workspace
    let item: Approval
    @State private var choice: Approval.Option?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(item.taskTitle, systemImage: "exclamationmark.triangle.fill")
                .font(.subheadline).foregroundStyle(.orange)
            Text(item.title).bold()
            if let detail = item.detail { Text(detail).font(.footnote.monospaced()).textSelection(.enabled) }
            ForEach(item.options) { option in
                Button(option.label) { choice = option }
                    .buttonStyle(.bordered)
                    .tint(option.kind.hasPrefix("reject") ? .red : .indigo)
                    .disabled(workspace.working)
            }
        }
        .padding(.vertical, 6)
        .confirmationDialog(item.title, isPresented: .init(get: { choice != nil },
                            set: { if !$0 { choice = nil } }), titleVisibility: .visible, presenting: choice) { option in
            Button(option.label) { Task { await workspace.respond(item, option) } }
        } message: { option in
            Text(option.kind.hasSuffix("Always") ? "此选项还会影响后续请求，请确认。" : "确认提交本次审批？")
        }
    }
}

struct NewSessionView: View {
    let workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @State private var projectID = ""
    @State private var provider = ""
    @State private var prompt = ""
    @State private var isolated = false

    private var project: Project? { workspace.projects.first { $0.id == projectID } }
    private var agents: [Provider] { workspace.matchingProviders(project) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("项目", selection: $projectID) {
                        Text("选择项目").tag("")
                        ForEach(workspace.projects) { item in
                            Text(item.name + (item.sshHostId.map { " · SSH \($0)" } ?? "")).tag(item.id)
                        }
                    }
                    Picker("Agent", selection: $provider) {
                        Text("选择 Agent").tag("")
                        ForEach(agents) { Text($0.displayName).tag($0.id) }
                    }
                    if project?.isGit == true { Toggle("独立工作树", isOn: $isolated) }
                } footer: {
                    if workspace.projects.isEmpty { Text("请先在桌面端添加项目。") }
                    else if agents.isEmpty { Text("请先在该项目所在主机上配置可用的 Agent。") }
                    else { Text("新任务使用「询问」审批策略。") }
                }
                Section("任务说明") {
                    TextField("希望 Agent 做什么？", text: $prompt, axis: .vertical).lineLimit(5...12)
                }
            }
            .navigationTitle("新建任务").navigationBarTitleDisplayMode(.inline)
            .onAppear { projectID = workspace.projects.first?.id ?? "" }
            .onChange(of: projectID) {
                provider = agents.first?.id ?? ""
                isolated = false
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("创建") {
                        let input = NewSession(workspaceId: projectID, provider: provider,
                                               initialPrompt: [Block(prompt)], useWorktree: isolated)
                        Task { if await workspace.create(input) { dismiss() } }
                    }.disabled(workspace.working || project == nil || !agents.contains { $0.id == provider }
                               || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }.workspaceErrors(workspace)
    }
}

private extension View {
    @ViewBuilder func conversationAnchors() -> some View {
        if #available(iOS 18, *) {
            defaultScrollAnchor(.bottom).defaultScrollAnchor(.top, for: .alignment)
        } else {
            defaultScrollAnchor(.bottom)
        }
    }
}
