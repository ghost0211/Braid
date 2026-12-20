import SwiftUI

struct NewSessionView: View {
    let workspace: Workspace
    let initial: String?
    let created: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var id = ""
    @State private var provider = ""
    @State private var prompt = ""
    @State private var policy = "ask"
    @State private var isolated = false
    @State private var branch: String?
    @State private var branches: Branches?
    @State private var branchError: String?
    @State private var model: String?
    @State private var effort: String?
    @State private var confirming = false

    private var project: Project? { workspace.projects.first { $0.id == id } }
    private var agents: [Provider] { workspace.matchingProviders(project) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("项目", selection: $id) {
                        Text("选择项目").tag("")
                        ForEach(workspace.projects) { item in
                            Label(workspace.projectLabel(item), systemImage: item.sshHostId == nil ? "desktopcomputer" : "terminal")
                                .tag(item.id)
                        }
                    }.pickerStyle(.navigationLink)
                    if let project {
                        let group = ProjectGroup(project, providers: workspace.providers)
                        Label(group.hostLabel, systemImage: group.icon).foregroundStyle(.secondary).font(.subheadline)
                        if let path = project.path, project.displayName != "自由会话" {
                            Text(path).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
                        }
                    }
                    Picker("Agent", selection: $provider) {
                        Text("选择 Agent").tag("")
                        ForEach(agents) { Text($0.shortName).tag($0.id) }
                    }
                } footer: {
                    if workspace.projects.isEmpty { Text("请先在桌面端添加项目。") }
                    else if agents.isEmpty { Text("当前主机没有就绪的 Agent，请检查桌面端配置。") }
                }
                if !provider.isEmpty {
                    ModelOptions(workspace: workspace, provider: provider, model: $model, effort: $effort)
                        .id([id, provider])
                }
                Section {
                    Picker("审批策略", selection: $policy) {
                        Text("询问").tag("ask")
                        Text("自动编辑").tag("autoEdit")
                        Text("全自动").tag("fullAuto")
                    }
                    if project?.isGit == true {
                        Toggle("独立工作树", isOn: $isolated)
                        if isolated {
                            Picker("基准分支", selection: $branch) {
                                Text("当前分支").tag(nil as String?)
                                ForEach(branches?.branches ?? [], id: \.self) { Text($0).tag(Optional($0)) }
                            }
                            if let branchError { Text(branchError).font(.caption).foregroundStyle(.orange) }
                        }
                    }
                } footer: {
                    if policy == "fullAuto" { Text("全自动会自动批准 Agent 的操作。").foregroundStyle(.red) }
                }
                Section("任务说明") {
                    TextField("希望 Agent 做什么？", text: $prompt, axis: .vertical).lineLimit(4...12)
                }
            }
            .navigationTitle("新建任务").navigationBarTitleDisplayMode(.inline)
            .onAppear { if id.isEmpty { id = initial ?? workspace.projects.first?.id ?? "" } }
            .onChange(of: id) {
                let preferred = project?.defaultProvider
                provider = agents.first { $0.id == preferred }?.id ?? agents.first?.id ?? ""
                model = project?.defaultProvider == provider ? project?.defaultModel : nil
                effort = project?.defaultEffort
                policy = project?.defaultApprovalPolicy ?? "ask"
                isolated = project?.isGit == true && project?.defaultUseWorktree == true
                branches = nil
                branch = nil
                branchError = nil
            }
            .onChange(of: provider) {
                model = project?.defaultProvider == provider ? project?.defaultModel : nil
                effort = project?.defaultProvider == provider ? project?.defaultEffort : nil
            }
            .task(id: id) {
                guard project?.isGit == true else { return }
                do {
                    let response = try await workspace.branches(for: id)
                    if !Task.isCancelled { branches = response }
                } catch { if !Task.isCancelled { branchError = error.localizedDescription } }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("创建") {
                        if policy == "fullAuto" { confirming = true }
                        else { create() }
                    }.disabled(workspace.working || project == nil || !agents.contains { $0.id == provider }
                               || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .alert("允许 Agent 自动批准操作？", isPresented: $confirming) {
                Button("取消", role: .cancel) {}
                Button("以全自动模式创建", role: .destructive) { create() }
            }
        }.workspaceErrors(workspace)
    }

    private func create() {
        let input = NewSession(workspaceId: id, provider: provider, initialPrompt: [Block(prompt)],
                               useWorktree: isolated, approvalPolicy: policy, model: model,
                               effort: effort, baseBranch: isolated ? branch : nil)
        Task {
            if await workspace.create(input) {
                created()
                dismiss()
            }
        }
    }
}

struct ModelOptions: View {
    let workspace: Workspace
    let provider: String
    @Binding var model: String?
    @Binding var effort: String?
    @State private var models: [AgentModel] = []
    @State private var issue: String?
    @State private var loading = true

    private var efforts: [String] {
        if let values = models.first(where: { $0.id == model })?.efforts, !values.isEmpty { return values }
        return ["low", "medium", "high", "xHigh", "max"]
    }

    var body: some View {
        Section {
            Picker("模型", selection: $model) {
                Text("Agent 默认").tag(nil as String?)
                if let model, !models.contains(where: { $0.id == model }) { Text(model).tag(Optional(model)) }
                ForEach(models) { Text($0.displayName).tag(Optional($0.id)) }
            }
            Picker("思考强度", selection: $effort) {
                Text("默认").tag(nil as String?)
                ForEach(efforts, id: \.self) { value in
                    Text(["low":"低", "medium":"中", "high":"高", "xHigh":"极高", "max":"最大"][value] ?? value)
                        .tag(Optional(value))
                }
            }
            if loading { ProgressView("读取模型…") }
            if let issue { Text(issue).font(.caption).foregroundStyle(.orange) }
        }
        .onChange(of: efforts) { if let effort, !efforts.contains(effort) { self.effort = nil } }
        .task(id: provider) {
            do {
                let values = try await workspace.models(for: provider)
                if !Task.isCancelled { models = values }
            } catch { if !Task.isCancelled { issue = error.localizedDescription } }
            loading = false
        }
    }
}

struct ModelSheet: View {
    let workspace: Workspace
    let session: Session
    @State private var model: String?
    @State private var effort: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                ModelOptions(workspace: workspace, provider: session.provider, model: $model, effort: $effort)
            }
            .onAppear { model = session.model; effort = session.effort }
            .navigationTitle("模型与思考强度").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("应用") {
                        Task { if await workspace.configure(session, model: model, effort: effort) { dismiss() } }
                    }.disabled(workspace.working || (model == nil && session.model != nil))
                }
            }
        }.presentationDetents([.medium, .large]).workspaceErrors(workspace)
    }
}
