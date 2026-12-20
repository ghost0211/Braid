import SwiftUI
import PhotosUI

struct Conversation: View {
    let workspace: Workspace
    let session: Session
    @AppStorage("density") private var density = DetailLevel.compact.rawValue
    @AppStorage("readingSize") private var size = 17
    @State private var follow = true
    @State private var unseen = 0
    @State private var stopping = false
    @State private var modelSheet = false
    private struct DiffSelection: Identifiable {
        let id = UUID()
        let path: String?
    }
    @State private var selection: DiffSelection?
    @State private var pickerItem: PhotosPickerItem?
    @State private var importing = false
    @State private var planOpen = false

    private var draft: Binding<String> {
        Binding(get: { workspace.drafts[session.id] ?? "" },
                set: { workspace.drafts[session.id] = $0 })
    }

    private var pendingReply: Bool {
        workspace.questions.contains { $0.taskId == session.id && $0.mode == "promptReply" }
    }

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    if workspace.loading { ProgressView("正在加载历史…").frame(maxWidth: .infinity) }
                    ForEach(workspace.transcript?.groups(compact: density == DetailLevel.compact.rawValue) ?? []) { group in
                        if group.rows.first?.collapsible == true {
                            ActivityGroup(group: group, density: density, active: session.busy, open: openFile)
                                .id("\(group.id)-\(density)")
                        } else if let row = group.rows.first {
                            MessageRow(row: row)
                        }
                    }
                    PendingItems(workspace: workspace, taskID: session.id)
                    Color.clear.frame(height: 1).id("bottom")
                }
                .font(.system(size: CGFloat(size)))
                .padding().frame(maxWidth: 880).frame(maxWidth: .infinity)
            }
            .conversationAnchors()
            .scrollDismissesKeyboard(.interactively)
            .simultaneousGesture(DragGesture().onChanged { if $0.translation.height > 16 { follow = false } })
            .onChange(of: workspace.transcript?.cursor) {
                if follow { reader.scrollTo("bottom", anchor: .bottom) }
                else { unseen += 1 }
            }
            .onChange(of: workspace.pendingCount) { if follow { reader.scrollTo("bottom", anchor: .bottom) } }
            .overlay(alignment: .bottomTrailing) {
                if !follow {
                    Button {
                        follow = true
                        unseen = 0
                        withAnimation { reader.scrollTo("bottom", anchor: .bottom) }
                    } label: {
                        Label(unseen == 0 ? "回到底部" : "\(unseen) 条更新", systemImage: "arrow.down")
                            .font(.caption.bold())
                    }.buttonStyle(.borderedProminent).buttonBorderShape(.capsule).padding()
                }
            }
        }
        .safeAreaInset(edge: .bottom) { composer }
        .navigationTitle(session.title).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button { openFile(nil) } label: {
                    Label("文件改动", systemImage: "doc.text.magnifyingglass")
                }
                Button { workspace.generation += 1 } label: { Label("同步", systemImage: "arrow.clockwise") }
            }
        }
        .sheet(isPresented: $modelSheet) { ModelSheet(workspace: workspace, session: session) }
        .sheet(item: $selection) { item in
            Changes(workspace: workspace, taskID: session.id, initialPath: item.path)
        }
        .confirmationDialog("停止当前任务？", isPresented: $stopping, titleVisibility: .visible) {
            Button("停止运行", role: .destructive) { command("cancel") }
        }
        .task(id: pickerItem) {
            guard let pickerItem else { return }
            importing = true
            defer { importing = false; self.pickerItem = nil }
            do {
                guard let data = try await pickerItem.loadTransferable(type: Data.self),
                      let picture = await ImageAttachment.prepare(data) else {
                    workspace.problem = "图片格式不支持或文件过大。"
                    return
                }
                if !Task.isCancelled { workspace.photos[session.id] = picture }
            } catch { if !Task.isCancelled { workspace.problem = error.localizedDescription } }
        }
    }

    private func openFile(_ name: String?) { selection = DiffSelection(path: name) }

    private func command(_ name: String) {
        Task {
            await workspace.perform { try await workspace.api?.post(["tasks", session.id, name]) }
        }
    }

    @ViewBuilder private var statusLine: some View {
        if let plan = workspace.transcript?.plan, !plan.isEmpty {
            DisclosureGroup("计划 · \(plan.filter { $0.status == "completed" }.count)/\(plan.count)", isExpanded: $planOpen) {
                ScrollView {
                    VStack(alignment: .leading) {
                        ForEach(plan.indices, id: \.self) { i in
                            let step = plan[i]
                            Label(step.content, systemImage: step.status == "completed" ? "checkmark.circle.fill"
                                  : step.status == "inProgress" ? "clock" : "circle")
                            .foregroundStyle(step.status == "inProgress" ? Color.indigo : .secondary)
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }.frame(maxHeight: 130)
            }.font(.footnote)
        }
        if pendingReply {
            Text("请先回答上方问卷，再发送图片。").font(.caption).foregroundStyle(.orange)
        } else if session.idleRecovery {
            Text("会话已休眠，发送消息后自动恢复。").font(.caption).foregroundStyle(.secondary)
        } else if ["failed", "cancelled", "disconnected"].contains(session.status), workspace.api != nil {
            Button(session.status == "disconnected" ? "重新连接会话" : "重试上一轮", systemImage: "arrow.clockwise") {
                command("retry")
            }.font(.footnote).disabled(workspace.working)
        }
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 9) {
            statusLine
            HStack {
                Button { modelSheet = true } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "slider.horizontal.3")
                        Text([session.model ?? workspace.providerName(session.provider), session.effort]
                            .compactMap { $0 }.joined(separator: " · ")).lineLimit(1).truncationMode(.middle)
                    }
                }.disabled(session.busy).buttonStyle(.bordered).buttonBorderShape(.capsule)
                if session.approvalPolicy == "fullAuto" { Text("全自动").foregroundStyle(.red).bold() }
                Spacer()
                if let context = workspace.transcript?.context { Text(context).lineLimit(1) }
                Label(session.state.label, systemImage: session.state.symbol).fixedSize()
            }.font(.caption).foregroundStyle(.secondary)
            if let picture = workspace.photos[session.id] {
                HStack {
                    ImageAttachment(picture: picture, height: 60)
                    Button("移除图片", systemImage: "xmark.circle.fill") { workspace.photos[session.id] = nil }
                        .labelStyle(.iconOnly).disabled(workspace.working)
                }
            }
            HStack(alignment: .bottom, spacing: 10) {
                if workspace.providers.first(where: { $0.id == session.provider })?.capabilities?.images != false {
                    PhotosPicker(selection: $pickerItem, matching: .images) {
                        if importing { ProgressView() }
                        else { Label("添加图片", systemImage: "photo").font(.title3).padding(.vertical, 5) }
                    }.disabled(pendingReply || importing || workspace.working)
                }
                TextField("发送消息", text: draft, axis: .vertical)
                    .lineLimit(1...6).textFieldStyle(.roundedBorder)
                if session.busy && workspace.api != nil {
                    Button { stopping = true } label: { Label("停止运行", systemImage: "stop.circle.fill").font(.title) }
                        .tint(.red).disabled(workspace.working)
                } else {
                    Button {
                        let text = draft.wrappedValue
                        Task {
                            follow = true
                            unseen = 0
                            if await workspace.send(text, to: session.id), draft.wrappedValue == text {
                                workspace.drafts.removeValue(forKey: session.id)
                            }
                        }
                    } label: { Label("发送", systemImage: "arrow.up.circle.fill").font(.title) }
                    .disabled(!canSend)
                }
            }.labelStyle(.iconOnly)
        }
        .padding(.horizontal).padding(.vertical, 9).background(.bar)
    }

    private var canSend: Bool {
        guard !workspace.working, !session.busy, !importing else { return false }
        if workspace.photos[session.id] != nil { return !pendingReply }
        return !draft.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

private struct ActivityGroup: View {
    let group: Transcript.Group
    let density: String
    let active: Bool
    let open: (String?) -> Void
    @State private var expanded = false

    var body: some View {
        if density == DetailLevel.compact.rawValue && group.rows.count > 1 {
            DisclosureGroup(isExpanded: $expanded) {
                steps.padding(.leading, 12)
            } label: {
                Label(group.summary(active: active), systemImage: group.failed ? "exclamationmark.circle" : "list.bullet")
                    .foregroundStyle(group.failed ? Color.orange : .secondary).font(.subheadline)
            }.tint(.secondary)
        } else { steps }
    }

    private var steps: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(group.rows) { row in
                ActivityStep(row: row, active: active, open: open,
                             expanded: density == DetailLevel.expanded.rawValue)
            }
        }
    }
}

private struct ActivityStep: View {
    let row: Transcript.Row
    let active: Bool
    let open: (String?) -> Void
    @State var expanded: Bool

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            VStack(alignment: .leading, spacing: 8) {
                if let input = row.input { CodeBlock(language: "输入", text: input) }
                if row.role == .reasoning { MarkdownView(source: row.text).equatable().font(.subheadline) }
                else if !row.text.isEmpty { CodeBlock(language: row.role == .file ? "diff" : "输出", text: row.text) }
                if row.role == .file {
                    Button("查看文件改动") { open(row.title) }.font(.footnote)
                } else if row.text.isEmpty && row.input == nil { Text("暂无详情").font(.footnote).foregroundStyle(.secondary) }
            }.padding(.top, 6).frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            HStack(spacing: 6) {
                if active && row.running { ProgressView().controlSize(.small) }
                else {
                    Image(systemName: row.status == "failed" ? "xmark.circle.fill" :
                            row.role == .reasoning ? "brain" : row.role == .file ? "doc" : "terminal")
                }
                Text(row.title ?? row.category).lineLimit(1).truncationMode(.middle)
                if row.status == "failed" { Text("失败").font(.caption.bold()) }
            }.font(.subheadline).foregroundStyle(row.status == "failed" ? Color.red : .secondary)
        }.tint(.secondary)
    }
}

private struct MessageRow: View {
    let row: Transcript.Row
    @AppStorage("showTime") private var showTime = true

    var body: some View {
        switch row.role {
        case .user, .agent:
            VStack(alignment: .leading, spacing: 5) {
                ForEach(row.images.indices, id: \.self) { i in ImageAttachment(picture: row.images[i], height: 165) }
                if !row.text.isEmpty {
                    if row.role == .agent { MarkdownView(source: row.text).equatable() }
                    else { Text(verbatim: row.text).textSelection(.enabled) }
                }
                HStack(spacing: 8) {
                    if showTime, let time = row.time {
                        Text(Date(timeIntervalSince1970: Double(time) / 1000), style: .time)
                    }
                    if !row.text.isEmpty { CopyButton(value: row.text) }
                }.font(.caption).foregroundStyle(.secondary)
            }
            .padding(row.role == .user ? 12 : 0)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(row.role == .user ? Color.indigo.opacity(0.085) : .clear, in: RoundedRectangle(cornerRadius: 12))
        case .footer:
            Text(row.text).font(.caption).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .trailing).padding(.bottom, 4)
        case .question:
            Label(row.text, systemImage: "checkmark.circle").font(.subheadline).foregroundStyle(.secondary)
        case .error:
            Label(row.text, systemImage: "exclamationmark.circle").font(.subheadline).foregroundStyle(.red).textSelection(.enabled)
        default:
            Text(row.text).font(.footnote).foregroundStyle(.secondary).textSelection(.enabled)
        }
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
