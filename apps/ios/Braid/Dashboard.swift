import SwiftUI

struct Dashboard: View {
    @Environment(\.scenePhase) private var phase
    @Bindable var workspace: Workspace
    @State private var search = ""
    @State private var filter = "全部"
    @State private var collapsed = Set<ProjectGroup.Key>()
    private struct Creation: Identifiable {
        let id = UUID()
        let project: String?
    }
    @State private var creation: Creation?
    @State private var settings = false
    @State private var inbox = false
    @State private var rename: Session?
    @State private var title = ""
    @State private var removing: Session?

    private struct Subscription: Equatable {
        let id: String?
        let active: Bool
        let generation: Int
    }

    var body: some View {
        NavigationSplitView {
            sidebar
                .navigationTitle("任务")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button { settings = true } label: { Label("设置", systemImage: "gearshape") }
                    }
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        Button { inbox = true } label: {
                            HStack(spacing: 3) {
                                Image(systemName: workspace.pendingCount > 0 ? "tray.full.fill" : "tray")
                                if workspace.pendingCount > 0 { Text("\(workspace.pendingCount)").font(.caption.bold()) }
                            }
                            .foregroundStyle(workspace.pendingCount > 0 ? Color.orange : .primary)
                        }.accessibilityLabel("待办 \(workspace.pendingCount)")
                        Button { newTask(nil) } label: { Label("新建任务", systemImage: "square.and.pencil") }
                    }
                }
                .searchable(text: $search, prompt: "搜索项目、主机、任务或 Agent")
                .refreshable { workspace.generation += 1 }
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
                    Label(error + " · 点按重试", systemImage: "wifi.exclamationmark")
                        .font(.footnote).padding(10).frame(maxWidth: .infinity).background(.bar)
                }
            }
        }
        .sheet(item: $creation) { request in
            NewSessionView(workspace: workspace, initial: request.project) {
                search = ""
                filter = "全部"
                collapsed.removeAll()
            }
        }
        .sheet(isPresented: $inbox) { Inbox(workspace: workspace) }
        .sheet(isPresented: $settings) { SettingsView(workspace: workspace) }
        .alert("重命名任务", isPresented: .init(get: { rename != nil }, set: { if !$0 { rename = nil } }),
               presenting: rename) { session in
            TextField("任务名称", text: $title)
            Button("取消", role: .cancel) {}
            Button("保存") {
                let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
                if !name.isEmpty { Task { await workspace.patch(session, TaskPatch(title: name)) } }
            }
        }
        .alert("删除任务？", isPresented: .init(get: { removing != nil }, set: { if !$0 { removing = nil } }),
               presenting: removing) { session in
            Button("取消", role: .cancel) {}
            Button("删除", role: .destructive) { Task { await workspace.delete(session) } }
        } message: { session in Text("将从\(workspace.host)删除「\(session.title)」和会话记录，此操作无法撤销。") }
        .workspaceErrors(workspace)
        .task(id: Subscription(id: workspace.selected, active: phase == .active, generation: workspace.generation)) {
            if phase == .active { await workspace.monitor() }
        }
    }

    private var sidebar: some View {
        let groups = workspace.projectGroups(query: search, filter: filter)
        return List(selection: $workspace.selected) {
            Section {
                VStack(spacing: 14) {
                    Button { settings = true } label: {
                        HStack {
                            Image(systemName: workspace.api == nil ? "play.square" : "desktopcomputer")
                            Text(workspace.host).lineLimit(1)
                            Spacer()
                            if workspace.api != nil {
                                Image(systemName: workspace.online ? "checkmark.circle.fill" : "arrow.triangle.2.circlepath")
                                    .foregroundStyle(workspace.online ? Color.green : .orange)
                                Text(workspace.online ? "已连接" : "重连中")
                            }
                        }.font(.subheadline).foregroundStyle(.secondary)
                    }.buttonStyle(.plain)
                    Picker("任务状态", selection: $filter) {
                        ForEach(["全部", "运行中", "待办", "空闲", "失败"], id: \.self) { Text($0) }
                    }.pickerStyle(.segmented)
                }
            }.listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
            if groups.isEmpty {
                if workspace.api != nil && !workspace.online && workspace.syncError == nil { ProgressView("正在同步项目…") }
                else {
                    ContentUnavailableView(search.isEmpty ? "暂无符合条件的任务" : "没有搜索结果",
                                           systemImage: "text.magnifyingglass")
                        .listRowBackground(Color.clear)
                }
            }
            ForEach(groups) { group in
                Section {
                    if !collapsed.contains(group.id) || !search.isEmpty {
                        if group.sessions.isEmpty {
                            Button("新建首个会话") { newTask(group.id.project) }
                                .font(.subheadline)
                        }
                        ForEach(group.sessions) { session in
                            NavigationLink(value: session.id) {
                                SessionRow(session: session, provider: workspace.providerName(session.provider))
                            }
                            .contextMenu { actions(session) }
                            .swipeActions(allowsFullSwipe: false) {
                                Button("归档", systemImage: "archivebox") { archive(session) }.tint(.orange)
                                Button("重命名", systemImage: "pencil") { editTitle(session) }.tint(.indigo)
                            }
                        }
                    }
                } header: { header(group) }
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(14)
    }

    private func header(_ group: ProjectGroup) -> some View {
        HStack(spacing: 5) {
            Button {
                withAnimation(.easeOut(duration: 0.18)) {
                    if collapsed.contains(group.id) { collapsed.remove(group.id) }
                    else { collapsed.insert(group.id) }
                }
            } label: {
                HStack(spacing: 9) {
                    Image(systemName: group.icon)
                        .font(.body.weight(.medium)).foregroundStyle(group.remote ? Color.teal : .indigo)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(group.title).font(.headline).foregroundStyle(Color(uiColor: .label)).lineLimit(1)
                        Text(group.hostLabel).font(.footnote).foregroundStyle(Color(uiColor: .secondaryLabel)).lineLimit(1)
                    }
                    Spacer()
                    Text("\(group.sessions.count)").monospacedDigit()
                    Image(systemName: collapsed.contains(group.id) && search.isEmpty ? "chevron.right" : "chevron.down")
                        .font(.caption2.bold())
                }.frame(minHeight: 40).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityLabel("\(group.label)，\(group.sessions.count) 个任务")
            if workspace.projects.contains(where: { $0.id == group.id.project && $0.sshHostId == group.id.host }) {
                Button { newTask(group.id.project) } label: { Image(systemName: "plus").frame(width: 32, height: 40) }
                    .accessibilityLabel("在\(group.label)新建任务")
            }
        }.textCase(nil).padding(.horizontal, -10).padding(.bottom, 3)
    }

    @ViewBuilder private func actions(_ session: Session) -> some View {
        Button(session.pinned == true ? "取消置顶" : "置顶", systemImage: "pin") {
            Task { await workspace.patch(session, TaskPatch(pinned: session.pinned != true)) }
        }
        Button("重命名", systemImage: "pencil") { editTitle(session) }
        Button("归档", systemImage: "archivebox") { archive(session) }
        Button("删除", systemImage: "trash", role: .destructive) { removing = session }
    }

    private func editTitle(_ session: Session) { title = session.title; rename = session }
    private func archive(_ session: Session) { Task { await workspace.patch(session, TaskPatch(archived: true)) } }
    private func newTask(_ id: String?) { creation = Creation(project: id) }
}

private struct SessionRow: View {
    let session: Session
    let provider: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                if session.pinned == true { Image(systemName: "pin.fill").font(.caption).foregroundStyle(.indigo) }
                Text(session.title).font(.headline).lineLimit(1)
                Spacer()
                Text(Date(timeIntervalSince1970: Double(session.updatedAt) / 1000), format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
                    .foregroundStyle(.secondary).font(.caption)
            }
            if let activity = session.lastActivity, !activity.isEmpty {
                Text(activity).lineLimit(2).foregroundStyle(.secondary).font(.subheadline)
            }
            HStack {
                Label(session.state.label, systemImage: session.state.symbol)
                    .labelStyle(.titleAndIcon).foregroundStyle(statusColor).fixedSize()
                Text(provider).foregroundStyle(.secondary).lineLimit(1)
                if session.approvalPolicy == "fullAuto" { Text("全自动").foregroundStyle(.red) }
                Spacer()
                if let stats = session.diffStats, stats.files > 0 {
                    Text("+\(stats.additions)").foregroundStyle(.green)
                    Text("−\(stats.deletions)").foregroundStyle(.red)
                }
            }.font(.caption)
        }.padding(.vertical, 4)
    }

    private var statusColor: Color {
        switch session.status {
        case "failed": .red
        case "awaitingApproval": .orange
        default: session.busy || session.unread ? .indigo : .secondary
        }
    }
}
