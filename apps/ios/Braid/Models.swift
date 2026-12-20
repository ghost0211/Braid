import Foundation

struct Session: Identifiable, Decodable {
    let id, workspaceId: String
    var title: String
    let provider: String
    var status: String
    let approvalPolicy: String
    let updatedAt: Int64
    var lastActivity: String?
    var archived = false
    var unread = false
    var pinned: Bool?
    var model, effort, cwd: String?
    var diffStats: DiffStats?
    var lastEventSeq: Int64?
    var idleRecovery: Bool {
        status == "disconnected" && lastActivity?.contains("发送消息时将自动恢复") == true
    }

    var busy: Bool { ["starting", "running", "awaitingApproval"].contains(status) }

    var state: (label: String, symbol: String) {
        switch status {
        case "starting": ("启动中", "clock")
        case "running": ("运行中", "play.circle.fill")
        case "awaitingApproval": ("待审批", "exclamationmark.triangle.fill")
        case "failed": ("失败", "xmark.circle.fill")
        case "cancelled": ("已停止", "stop.circle")
        case "disconnected": idleRecovery ? ("已休眠", "moon.zzz") : ("已断开", "wifi.slash")
        case "idle": unread ? ("未读", "circle.fill") : ("空闲", "circle")
        default: (status, "questionmark.circle")
        }
    }
}

struct Project: Identifiable, Decodable {
    let id, name: String
    var sshHostId: String?
    var isGit: Bool?
    var path, defaultProvider, defaultModel, defaultEffort, defaultApprovalPolicy: String?
    var defaultUseWorktree: Bool?
    var displayName: String { id == "__scratch__" || name == "__scratch__" ? "自由会话" : name }
    var archived = false
}

struct Provider: Identifiable, Decodable {
    let id, displayName, status: String
    struct Capabilities: Decodable { let images: Bool }
    var capabilities: Capabilities?
    var shortName: String { displayName.components(separatedBy: " · ").first ?? displayName }
}

struct Approval: Identifiable, Decodable {
    struct Option: Decodable, Identifiable {
        let id, label, kind: String
    }
    var id: String { taskId + "/" + requestId }
    let taskId, taskTitle, requestId, title: String
    let detail: String?
    let options: [Option]
}

struct Block: Codable {
    struct Payload: Codable { let text: String }
    struct Picture: Codable { let mimeType, dataBase64: String }
    struct File: Codable { let path: String }
    var image: Picture?
    var fileRef: File?
    var text: Payload?
    init(image: Picture) { self.image = image }
    init(_ value: String) { text = Payload(text: value) }
}

struct Prompt: Encodable {
    let content: [Block]
}

struct NewSession: Encodable {
    let workspaceId, provider: String
    let initialPrompt: [Block]
    let useWorktree: Bool
    var approvalPolicy = "ask"
    var model, effort, baseBranch: String?
}

struct EventPage: Decodable {
    let events: [Envelope]
    let hasMore: Bool
}

struct Envelope: Decodable {
    let taskId: String
    let seq: Int64
    let event: Event
    var ts: Int64?
}

struct DiffStats: Decodable {
    let files, additions, deletions: Int
}

struct TaskPatch: Encodable {
    var title: String?
    var pinned, archived, unread: Bool?
}

struct AgentModel: Decodable, Identifiable {
    let id, displayName: String
    let efforts: [String]
    let isDefault: Bool
}

struct Branches: Decodable {
    let current: String?
    let branches: [String]
}

struct Question: Decodable, Identifiable {
    struct Option: Decodable, Identifiable {
        let id, label: String
        var description: String?
        var recommended = false
    }
    let id, prompt: String
    var header: String?
    var options: [Option] = []
    var multiSelect = false
    var allowOther = false
    var isSecret = false
}

struct Questionnaire: Decodable, Identifiable {
    let taskId, taskTitle, requestId, mode: String
    var title, itemId: String?
    let questions: [Question]
    var id: String { taskId + "/" + requestId }

    static func distinct(_ items: [Self]) -> [Self] {
        let blocking = Set(items.filter { $0.mode == "blockingRpc" }.compactMap { item in
            item.itemId.map { item.taskId + "/" + $0 }
        })
        return items.filter { item in
            guard item.mode == "promptReply", let id = item.itemId, !id.isEmpty else { return true }
            return !blocking.contains(item.taskId + "/" + id)
        }
    }
}

struct Answer: Codable {
    let questionId: String
    let selectedOptionIds, selectedLabels: [String]
    let customText: String?
}

struct QuestionResponse: Encodable {
    let answers: [Answer]
    let dismissed: Bool
}

/// The gateway can send the same project name from different hosts.
struct ProjectGroup: Identifiable {
    struct Key: Hashable {
        let project: String
        let host: String?
    }
    let id: Key
    let title, hostLabel: String
    var sessions: [Session] = []
    var remote: Bool { id.host != nil }
    var icon: String { remote ? "terminal" : "desktopcomputer" }
    var label: String { title + " · " + hostLabel }

    static func providerHost(_ provider: String) -> String? {
        let parts = provider.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "ssh", !parts[1].isEmpty else { return nil }
        return String(parts[1])
    }

    private static func readable(_ text: String?) -> String? {
        guard let name = text?.trimmingCharacters(in: .whitespaces), !name.isEmpty,
              name.range(of: "[a-zA-Z0-9]{26}", options: .regularExpression) == nil else { return nil }
        return name
    }

    init(_ project: Project?, providers: [Provider], session: Session? = nil) {
        let pathHost = project?.path.flatMap { $0.hasPrefix("ssh://") ? URL(string: $0)?.host : nil }
        let host = project?.sshHostId.flatMap { $0.isEmpty ? nil : $0 }
            ?? session.flatMap { Self.providerHost($0.provider) } ?? pathHost
        let projectID = project?.id ?? session?.workspaceId ?? ""
        id = Key(project: projectID, host: host)
        let folder = session?.cwd?.split(whereSeparator: { $0 == "\\" || $0 == "/" }).last.map(String.init)
        title = project?.displayName ?? (projectID == "__scratch__" ? "自由会话" : Self.readable(folder) ?? "未关联项目")
        if let host {
            let name = providers.lazy.filter { $0.id.hasPrefix("ssh:\(host):") }.compactMap { provider in
                Self.readable(provider.displayName.components(separatedBy: " · ").dropFirst().last)
            }.first ?? Self.readable(pathHost)
            hostLabel = name.map { "SSH · " + $0 } ?? "SSH"
        } else {
            hostLabel = "服务端本地"
        }
    }
}
