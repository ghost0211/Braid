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
    var selected: String? {
        didSet {
            if selected != oldValue {
                transcript = selected.map { demos[$0] ?? Transcript(taskId: $0) }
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
        let snapshot = try await (list, pending, groups, agents)
        try Task.checkCancellation()
        sessions = snapshot.0.filter { !$0.archived }
        approvals = snapshot.1
        projects = snapshot.2.filter { !$0.archived }
        providers = snapshot.3
        if let selected, !sessions.contains(where: { $0.id == selected }) { self.selected = nil }
        try await catchUp(api)
        syncError = nil
    }

    private func catchUp(_ api: Gateway) async throws {
        guard let transcript else { return }
        let updated = try await api.catchUp(transcript)
        try Task.checkCancellation()
        if selected == updated.taskId { self.transcript = updated }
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
                sessions.removeAll { $0.id == session.id }
                if !session.archived { sessions.insert(session, at: 0) }
                if session.archived && selected == session.id { selected = nil }
                if session.status == "awaitingApproval" || approvals.contains(where: { $0.taskId == session.id }) {
                    try await refreshApprovals(api)
                }
            }
        case "taskEvent":
            guard let event = frame.envelope, selected == event.taskId, let cursor = transcript?.cursor else { return }
            if event.seq > cursor + 1 { try await catchUp(api) }
            transcript?.append([event])
            if ["permissionRequested", "permissionResolved"].contains(event.event.type) {
                try await refreshApprovals(api)
            }
        case "notification": try await refreshApprovals(api)
        default: break
        }
    }

    private func refreshApprovals(_ api: Gateway) async throws {
        let list: [Approval] = try await api.fetch(["approvals", "pending"])
        try Task.checkCancellation()
        approvals = list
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
        } catch {
            problem = error.localizedDescription
        }
        return false
    }

    func send(_ text: String, to id: String) async -> Bool {
        await perform {
            if let api {
                try await api.post(["tasks", id, "prompt"], body: JSONEncoder().encode(Prompt(content: [Block(text)])))
            } else {
                appendDemo(text, to: id)
            }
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
                                  approvalPolicy: "ask", updatedAt: Int64(Date.now.timeIntervalSince1970 * 1000))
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

    private func appendDemo(_ text: String, to id: String) {
        var log = demos[id] ?? Transcript(taskId: id)
        log.demo(.user, text)
        log.demo(.agent, "已收到这条演示消息。配对桌面端后，所选 Agent 会在你的电脑上执行任务。")
        demos[id] = log
        if selected == id { transcript = log }
    }

    private func loadDemo() {
        projects = [Project(id: "demo", name: "Braid")]
        providers = [Provider(id: "codex", displayName: "Codex", status: "ready")]
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        let first = Session(id: "a", workspaceId: "demo", title: "验证离线缓存", provider: "codex",
                            status: "awaitingApproval", approvalPolicy: "ask", updatedAt: now,
                            lastActivity: "等待批准运行单元测试")
        sessions = [first, Session(id: "b", workspaceId: "demo", title: "梳理移动端导航", provider: "agy",
                                  status: "idle", approvalPolicy: "ask", updatedAt: now - 720000,
                                  lastActivity: "已整理 iPhone 和 iPad 的导航方案", unread: true)]
        approvals = [Approval(taskId: "a", taskTitle: first.title, requestId: "sample", title: "运行单元测试",
                              detail: "swift test --filter CacheTests",
                              options: [.init(id: "no", label: "拒绝", kind: "rejectOnce"),
                                        .init(id: "yes", label: "允许一次", kind: "allowOnce")])]
        var test = Transcript(taskId: "a")
        test.demo(.user, "检查缓存过期后能不能自动刷新。")
        test.demo(.agent, "已补充过期和断网两个测试用例。需要运行测试来确认结果。")
        demos["a"] = test
        var navigation = Transcript(taskId: "b")
        navigation.demo(.user, "手机和平板如何共用任务列表？")
        navigation.demo(.agent, "使用 NavigationSplitView。iPhone 点选任务后进入会话，iPad 横屏时将任务列表保留在左侧。")
        demos["b"] = navigation
    }
}
