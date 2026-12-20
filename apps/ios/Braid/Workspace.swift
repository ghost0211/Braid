import SwiftUI

@Observable @MainActor
final class Account {
    private let vault = Vault()
    var workspace: Workspace?
    var problem: String?
    var pairing = false
    var address = ""
    var code = ""

    init() {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-BraidOfflineTests")
            || ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil { return }
        #endif
        do {
            if let saved = try vault.read() { workspace = Workspace(saved) }
        } catch { problem = error.localizedDescription }
    }

    func importLink(_ url: URL) {
        guard workspace == nil, !pairing else { return }
        do { apply(try Pairing(link: url)) }
        catch { problem = error.localizedDescription }
    }

    func apply(_ pair: Pairing) {
        guard workspace == nil, !pairing else { return }
        address = pair.url.absoluteString
        code = pair.code
    }

    func connect(_ input: Pairing, device: String) async {
        guard !pairing else { return }
        pairing = true
        defer { pairing = false }
        do {
            let connection = try await Gateway.exchange(input, device: device)
            try vault.save(connection)
            address = ""
            code = ""
            workspace = Workspace(connection)
        } catch { problem = error.localizedDescription }
    }

    func leave(_ current: Workspace, revoked: Bool = false) {
        guard current === workspace else { return }
        workspace = nil
        if current.api != nil {
            do {
                try vault.clear()
                if revoked { problem = GatewayError.revoked.localizedDescription }
            } catch { problem = error.localizedDescription }
        }
    }
}

@Observable @MainActor
final class Workspace {
    let api: Gateway?
    let host: String
    var sessions: [Session] = []
    var projects: [Project] = []
    var providers: [Provider] = []
    var approvals: [Approval] = []
    var questions: [Questionnaire] = []
    var pendingCount: Int { approvals.count + questions.count }
    var photos: [String: Block.Picture] = [:]
    var loading = false
    private var recent: [Transcript] = []
    var selected: String? {
        didSet {
            if selected != oldValue {
                if api != nil, let previous = transcript, previous.cursor > 0 {
                    recent.removeAll { $0.taskId == previous.taskId }
                    recent = Array((recent + [previous]).suffix(3))
                }
                transcript = selected.map { id in
                    demos[id] ?? recent.first(where: { $0.taskId == id }) ?? Transcript(taskId: id)
                }
                loading = api != nil && selected != nil && transcript?.cursor == 0
                if api == nil, let index = sessions.firstIndex(where: { $0.id == selected }) {
                    sessions[index].unread = false
                }
            }
        }
    }
    var transcript: Transcript?
    var drafts: [String: String] = [:]
    var online = false
    var problem: String?
    var syncError: String?
    var working = false
    var revoked = false
    var generation = 0
    private var demos: [String: Transcript] = [:]

    init(_ connection: Connection?) {
        api = connection.map { Gateway(base: $0.url, token: $0.accessToken) }
        host = connection?.hostName ?? "离线演示"
        if connection == nil { loadDemo() }
    }

    func matchingProviders(_ project: Project?) -> [Provider] {
        providers.filter { provider in
            guard provider.status == "ready" else { return false }
            if let host = project?.sshHostId { return provider.id.hasPrefix("ssh:\(host):") }
            return !provider.id.hasPrefix("ssh:")
        }
    }

    /// The socket reader waits for catch-up. Buffered live frames are then de-duplicated by cursor.
    private func refresh(_ api: Gateway) async throws {
        async let list: [Session] = api.fetch(["tasks"], query: [.init(name: "archived", value: "false")])
        async let pending: [Approval] = api.fetch(["approvals", "pending"])
        async let groups: [Project] = api.fetch(["workspaces"])
        async let agents: [Provider] = api.fetch(["providers"])
        async let forms = api.pendingQuestions()
        let snapshot = try await (list, pending, groups, agents, forms)
        try Task.checkCancellation()
        sessions = snapshot.0.filter { !$0.archived }
        approvals = snapshot.1
        projects = snapshot.2.filter { !$0.archived }
        providers = snapshot.3
        questions = snapshot.4
        if let selected, !sessions.contains(where: { $0.id == selected }) { self.selected = nil }
        try await catchUp(api)
        if let selected, sessions.contains(where: { $0.id == selected && $0.unread }) {
            let read = try? await api.patch(selected, TaskPatch(unread: false))
            if let read, !Task.isCancelled { upsert(read) }
        }
        syncError = nil
    }

    private func catchUp(_ api: Gateway) async throws {
        guard let transcript else { return }
        let updated = try await api.catchUp(transcript)
        try Task.checkCancellation()
        if selected == updated.taskId {
            self.transcript = updated
            loading = false
        }
    }

    private func receive(_ frame: Gateway.Frame, _ api: Gateway) async throws {
        switch frame.type {
        case "hello", "lagged":
            try await refresh(api)
            online = true
        case "providerUpdated":
            let updated: [Provider] = try await api.fetch(["providers"])
            try Task.checkCancellation()
            providers = updated
        case "taskUpdated":
            if let session = frame.task {
                if let before = sessions.first(where: { $0.id == session.id }), before.busy,
                   session.status == "idle" || session.status == "failed" {
                    TaskNotifications.post(session.status == "idle" ? "任务已完成" : "任务运行失败")
                }
                upsert(session)
                if session.status == "awaitingApproval" || approvals.contains(where: { $0.taskId == session.id })
                    || questions.contains(where: { $0.taskId == session.id }) {
                    try await refreshApprovals(api)
                }
            }
        case "taskEvent":
            guard let event = frame.envelope, selected == event.taskId, let cursor = transcript?.cursor else { return }
            if event.seq > cursor + 1 { try await catchUp(api) }
            transcript?.append([event])
            if ["permissionRequested", "permissionResolved", "questionRequested", "questionResolved"].contains(event.event.type) {
                try await refreshApprovals(api)
            }
        case "notification": try await refreshApprovals(api)
        default: break
        }
    }

    private func refreshApprovals(_ api: Gateway) async throws {
        async let pending: [Approval] = api.fetch(["approvals", "pending"])
        async let forms = api.pendingQuestions()
        let results = try await (pending, forms)
        try Task.checkCancellation()
        let prior = Set(approvals.map(\.id) + questions.map(\.id))
        if (results.0.map(\.id) + results.1.map(\.id)).contains(where: { !prior.contains($0) }) {
            TaskNotifications.post("有新的审批或问卷待处理")
        }
        approvals = results.0
        questions = results.1
    }

    func monitor() async {
        guard let api else { return }
        var delay = 1.0
        online = false
        while !Task.isCancelled && !revoked {
            do {
                try await api.listen(taskID: selected) { frame in
                    try await self.receive(frame, api)
                    if frame.type == "hello" { delay = 1 }
                }
            } catch {
                if Task.isCancelled { return }
                online = false
                loading = false
                if case GatewayError.revoked = error { revoked = true; return }
                // A reverse proxy can allow REST while blocking WebSocket upgrades.
                do {
                    try await refresh(api)
                    syncError = "实时连接中断，正在重连"
                } catch GatewayError.revoked {
                    revoked = true
                    return
                } catch {
                    if Task.isCancelled { return }
                    syncError = error.localizedDescription
                }
                try? await Task.sleep(for: .seconds(delay * Double.random(in: 0.8...1.2)))
                delay = min(delay * 2, 15)
            }
        }
    }

    @discardableResult
    func perform(_ operation: () async throws -> Void) async -> Bool {
        guard !working else { return false }
        working = true
        defer { working = false }
        do {
            try await operation()
            if api != nil && !online { generation += 1 }
            return true
        } catch GatewayError.revoked {
            revoked = true
        } catch GatewayError.http(409) {
            problem = GatewayError.http(409).localizedDescription
            generation += 1
        } catch {
            problem = error.localizedDescription
        }
        return false
    }

    func send(_ text: String, to id: String) async -> Bool {
        let image = photos[id]
        guard image == nil || !questions.contains(where: { $0.taskId == id && $0.mode == "promptReply" })
        else { problem = "请先完成问卷再发送图片。"; return false }
        var content = text.isEmpty ? [] : [Block(text)]
        if let image { content.append(Block(image: image)) }
        guard !content.isEmpty else { return false }
        return await perform {
            if let api {
                try await api.post(["tasks", id, "prompt"], body: JSONEncoder().encode(Prompt(content: content)))
            } else {
                appendDemo(text, to: id, image: image)
            }
            photos.removeValue(forKey: id)
        }
    }

    func create(_ input: NewSession) async -> Bool {
        await perform {
            let session: Session
            if let api {
                session = try await api.fetch(["tasks"], body: JSONEncoder().encode(input))
            } else {
                let text = input.initialPrompt.first?.text?.text ?? ""
                session = Session(id: UUID().uuidString, workspaceId: input.workspaceId,
                                  title: String(text.prefix(36)), provider: input.provider, status: "idle",
                                  approvalPolicy: input.approvalPolicy, updatedAt: Int64(Date.now.timeIntervalSince1970 * 1000),
                                  model: input.model, effort: input.effort)
                appendDemo(text, to: session.id)
            }
            sessions.removeAll { $0.id == session.id }
            sessions.insert(session, at: 0)
            selected = session.id
        }
    }

    func respond(_ approval: Approval, _ option: Approval.Option) async {
        await perform {
            if let api {
                try await api.post(["tasks", approval.taskId, "approvals", approval.requestId, "respond"],
                                   body: JSONEncoder().encode(["optionId": option.id]))
            } else {
                if let index = sessions.firstIndex(where: { $0.id == approval.taskId }) {
                    sessions[index].status = "idle"
                }
                demos[approval.taskId]?.demo(.activity, "审批结果 · " + option.label)
                if selected == approval.taskId { transcript = demos[approval.taskId] }
            }
            approvals.removeAll { $0.id == approval.id }
        }
    }

    private func appendDemo(_ text: String, to id: String, image: Block.Picture? = nil) {
        var log = demos[id] ?? Transcript(taskId: id)
        log.demo(.user, text, images: [image].compactMap { $0 })
        log.demo(.agent, "已收到这条演示消息。配对桌面端后，所选 Agent 会在你的电脑上执行任务。")
        demos[id] = log
        if selected == id { transcript = log }
    }

    private func loadDemo() {
        projects = [Project(id: "demo", name: "Braid", isGit: true, path: "/Projects/Braid"),
                    Project(id: "remote", name: "Braid", sshHostId: "lab", isGit: true, path: "ssh://devbox/srv/Braid")]
        providers = [Provider(id: "codex", displayName: "Codex", status: "ready"),
                     Provider(id: "ssh:lab:agy", displayName: "Antigravity · devbox", status: "ready")]
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        let first = Session(id: "a", workspaceId: "demo", title: "验证离线缓存", provider: "codex",
                            status: "awaitingApproval", approvalPolicy: "ask", updatedAt: now,
                            lastActivity: "等待批准运行单元测试")
        sessions = [first, Session(id: "b", workspaceId: "remote", title: "梳理移动端导航", provider: "ssh:lab:agy",
                                  status: "idle", approvalPolicy: "ask", updatedAt: now - 720000,
                                  lastActivity: "已整理 iPhone 和 iPad 的导航方案", unread: true)]
        approvals = [Approval(taskId: "a", taskTitle: first.title, requestId: "sample", title: "运行单元测试",
                              detail: "swift test --filter CacheTests",
                              options: [.init(id: "no", label: "拒绝", kind: "rejectOnce"),
                                        .init(id: "yes", label: "允许一次", kind: "allowOnce")])]
        questions = [Questionnaire(taskId: "a", taskTitle: first.title, requestId: "scope", mode: "blockingRpc",
                                   title: "测试范围", questions: [
                                      Question(id: "tests", prompt: "还需要验证哪些情况？", options: [
                                        .init(id: "offline", label: "断网恢复", recommended: true),
                                        .init(id: "timeout", label: "请求超时")
                                      ], multiSelect: true, allowOther: true)
                                   ])]
        var test = Transcript(taskId: "a")
        test.demo(.user, "检查缓存过期后能不能自动刷新。")
        test.demo(.agent, "已补充过期和断网两个测试用例。需要运行测试来确认结果。")
        demos["a"] = test
        var navigation = Transcript(taskId: "b")
        navigation.demo(.user, "手机和平板如何共用任务列表？")
        navigation.demo(.reasoning, "要让窄屏和宽屏共用选中状态，避免在旋转后重新拉取会话。", title: "思考过程 · 1.4 秒")
        navigation.demo(.tool, "找到 2 处导航入口。", title: "检索 NavigationStack")
        navigation.demo(.file, "", title: "Dashboard.swift")
        navigation.demo(.agent, """
        ## 导航方案
        使用 **双栏导航**，让两种设备共用一份 `selection` 状态。

        | 设备 | 选择任务后 |
        | --- | --- |
        | iPhone | 推入会话页 |
        | iPad | 右侧显示会话 |

        ```swift
        NavigationSplitView {
            TaskList()
        } detail: {
            Conversation()
        }
        ```
        """)
        navigation.demo(.footer, "本轮完成 · 4.8 秒 · 1,204 → 326 tokens")
        demos["b"] = navigation
    }
}

extension Workspace {
    func providerName(_ id: String) -> String {
        providers.first(where: { $0.id == id })?.shortName ?? (id.split(separator: ":").last.map(String.init) ?? id)
    }

    func projectLabel(_ project: Project) -> String { ProjectGroup(project, providers: providers).label }

    func projectGroups(query: String, filter: String) -> [ProjectGroup] {
        let byID = Dictionary(grouping: projects, by: \.id)
        var groups: [ProjectGroup] = []
        var indices: [ProjectGroup.Key: Int] = [:]
        func matches(_ text: String) -> Bool { query.isEmpty || text.localizedCaseInsensitiveContains(query) }
        for session in sessions.sorted(by: { a, b in
            if (a.pinned == true) != (b.pinned == true) { return a.pinned == true }
            return a.updatedAt > b.updatedAt
        }) {
            switch filter {
            case "运行中": guard ["starting", "running"].contains(session.status) else { continue }
            case "待办":
                guard session.status == "awaitingApproval" || questions.contains(where: { $0.taskId == session.id })
                        || approvals.contains(where: { $0.taskId == session.id }) else { continue }
            case "空闲": guard session.status == "idle" || session.idleRecovery else { continue }
            case "失败": guard session.status == "failed" else { continue }
            default: break
            }
            let group = ProjectGroup(byID[session.workspaceId]?.first, providers: providers, session: session)
            guard [group.label, providerName(session.provider), session.title, session.lastActivity ?? ""].contains(where: matches) else { continue }
            if let index = indices[group.id] { groups[index].sessions.append(session) }
            else {
                indices[group.id] = groups.count
                groups.append(group)
                groups[groups.count - 1].sessions.append(session)
            }
        }
        if filter == "全部" {
            let populated = Set(sessions.map(\.workspaceId))
            for project in projects where !populated.contains(project.id) {
                let group = ProjectGroup(project, providers: providers)
                if matches(group.label) { groups.append(group) }
            }
        }
        return groups
    }

    private func upsert(_ session: Session) {
        sessions.removeAll { $0.id == session.id }
        if !session.archived { sessions.insert(session, at: 0) }
        else { clearSession(session.id) }
    }

    private func clearSession(_ id: String) {
        if selected == id { selected = nil }
        sessions.removeAll { $0.id == id }
        recent.removeAll { $0.taskId == id }
        drafts[id] = nil
        photos[id] = nil
        demos[id] = nil
        approvals.removeAll { $0.taskId == id }
        questions.removeAll { $0.taskId == id }
    }

    func patch(_ session: Session, _ patch: TaskPatch) async {
        await perform {
            if let api {
                upsert(try await api.patch(session.id, patch))
            } else {
                var copy = session
                if let title = patch.title { copy.title = title }
                if let pinned = patch.pinned { copy.pinned = pinned }
                if let archived = patch.archived { copy.archived = archived }
                upsert(copy)
            }
        }
    }

    func delete(_ session: Session) async {
        await perform {
            try await api?.deleteTask(session.id)
            clearSession(session.id)
        }
    }

    func answer(_ form: Questionnaire, _ response: QuestionResponse) async {
        await perform {
            if let api {
                try await api.post(["tasks", form.taskId, "questions", form.requestId, "respond"],
                                   body: JSONEncoder().encode(response))
            } else {
                let labels = response.answers.flatMap(\.selectedLabels).joined(separator: "、")
                demos[form.taskId]?.demo(.question, response.dismissed ? "已跳过问卷" : "已回答 · " + labels)
                if selected == form.taskId { transcript = demos[form.taskId] }
            }
            questions.removeAll { $0.id == form.id }
        }
    }

    func models(for provider: String) async throws -> [AgentModel] {
        if let api { return try await api.fetch(["providers", provider, "models"]) }
        return [AgentModel(id: "demo", displayName: "演示模型", efforts: ["low", "medium", "high"], isDefault: true)]
    }

    func branches(for id: String) async throws -> Branches {
        if let api { return try await api.fetch(["workspaces", id, "branches"]) }
        return Branches(current: "main", branches: ["main", "develop"])
    }

    func configure(_ session: Session, model: String?, effort: String?) async -> Bool {
        await perform {
            if let api {
                defer { generation += 1 }
                if let model, session.model != model {
                    try await api.post(["tasks", session.id, "model"], body: JSONEncoder().encode(["model": model]))
                }
                if effort != session.effort {
                    try await api.post(["tasks", session.id, "effort"], body: JSONEncoder().encode(["effort": effort]))
                }
            } else {
                var copy = session
                copy.model = model
                copy.effort = effort
                upsert(copy)
            }
        }
    }
}
