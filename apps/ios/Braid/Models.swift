import Foundation

struct Session: Identifiable, Decodable {
    let id, workspaceId, title, provider: String
    var status: String
    let approvalPolicy: String
    let updatedAt: Int64
    var lastActivity: String?
    var archived = false
    var unread = false

    var busy: Bool { ["starting", "running", "awaitingApproval"].contains(status) }

    var state: (label: String, symbol: String) {
        switch status {
        case "starting": ("启动中", "clock")
        case "running": ("运行中", "play.circle.fill")
        case "awaitingApproval": ("待审批", "exclamationmark.triangle.fill")
        case "failed": ("失败", "xmark.circle.fill")
        case "cancelled": ("已停止", "stop.circle")
        case "disconnected": ("待恢复", "moon.zzz")
        case "idle": unread ? ("未读", "circle.fill") : ("空闲", "circle")
        default: (status, "questionmark.circle")
        }
    }
}

struct Project: Identifiable, Decodable {
    let id, name: String
    var sshHostId: String?
    var isGit: Bool?
    var archived = false
}

struct Provider: Identifiable, Decodable {
    let id, displayName, status: String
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
    let text: Payload?
    init(_ value: String) { text = Payload(text: value) }
}

struct Prompt: Encodable {
    let content: [Block]
}

struct NewSession: Encodable {
    let workspaceId, provider: String
    let initialPrompt: [Block]
    let useWorktree: Bool
    let approvalPolicy = "ask"
}

struct EventPage: Decodable {
    let events: [Envelope]
    let hasMore: Bool
}

struct Envelope: Decodable {
    let taskId: String
    let seq: Int64
    let event: Event
}

/// Decode only fields understood by this client so new event types remain harmless.
struct Event: Decodable {
    let type: String
    var itemId, text, message, title, path: String?
    var content: [Block]?

    enum Keys: CodingKey { case type, itemId, text, message, title, path, content }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        type = try fields.decode(String.self, forKey: .type)
        switch type {
        case "turnStarted":
            content = try fields.decode([Block].self, forKey: .content)
        case "messageDelta", "reasoningDelta":
            itemId = try fields.decode(String.self, forKey: .itemId)
            text = try fields.decode(String.self, forKey: .text)
        case "error", "notice":
            message = try fields.decode(String.self, forKey: .message)
        case "permissionRequested", "toolCallStarted":
            title = try fields.decode(String.self, forKey: .title)
        case "fileChanged":
            path = try fields.decode(String.self, forKey: .path)
        default: break
        }
    }
}

struct Transcript {
    struct Row: Identifiable {
        enum Role { case user, agent, reasoning, activity, error }
        let id: Int64
        let role: Role
        var text: String
    }

    let taskId: String
    init(taskId: String) { self.taskId = taskId }
    private(set) var cursor: Int64 = 0
    private(set) var rows: [Row] = []
    private var indices: [String: Int] = [:]

    /// Advance by the last delivered sequence, never the server's high-water mark.
    mutating func append(_ events: [Envelope]) {
        for frame in events.sorted(by: { $0.seq < $1.seq })
            where frame.taskId == taskId && frame.seq > cursor {
            cursor = frame.seq
            let event = frame.event
            switch event.type {
            case "turnStarted":
                indices.removeAll()
                let text = event.content?.map { $0.text?.text ?? "［附件］" }.joined(separator: "\n")
                add(.user, text)
            case "messageDelta", "reasoningDelta":
                let key = event.type + "/" + (event.itemId ?? "")
                if let index = indices[key] {
                    rows[index].text += event.text ?? ""
                } else {
                    indices[key] = rows.count
                    add(event.type == "messageDelta" ? .agent : .reasoning, event.text ?? "")
                }
            case "error": add(.error, event.message)
            case "notice": add(.activity, event.message)
            case "toolCallStarted", "permissionRequested": add(.activity, event.title)
            case "fileChanged": add(.activity, event.path)
            case "questionRequested": add(.activity, "有一份问卷待回答，请在桌面端处理。")
            default: break
            }
        }
    }

    mutating func add(_ role: Row.Role, _ value: String?) {
        if let value { rows.append(Row(id: cursor, role: role, text: value)) }
    }

    mutating func demo(_ role: Row.Role, _ text: String) {
        cursor += 1
        add(role, text)
    }
}
