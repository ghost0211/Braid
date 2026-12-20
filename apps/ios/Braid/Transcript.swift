import Foundation

struct PlanStep: Decodable {
    let content, status: String
}

private enum InputValue: Codable {
    case string(String), number(Double), flag(Bool), array([Self]), object([String: Self]), null

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let value = try? c.decode(String.self) { self = .string(value) }
        else if let value = try? c.decode(Bool.self) { self = .flag(value) }
        else if let value = try? c.decode(Double.self) { self = .number(value) }
        else if let value = try? c.decode([Self].self) { self = .array(value) }
        else { self = .object(try c.decode([String: Self].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .string(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .flag(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        }
    }

    var formatted: String? {
        if case .null = self { return nil }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(self)).map { String(decoding: $0, as: UTF8.self) }
    }
}

struct Event: Decodable {
    struct Usage: Decodable { let input, output: Int64 }
    struct Output: Decodable {
        struct Terminal: Decodable { let output: String; let exitCode: Int? }
        struct Diff: Decodable { let unifiedDiff: String }
        let text: Block.Payload?
        let terminal: Terminal?
        let diff: Diff?

        var value: String? {
            if let terminal {
                return terminal.output + (terminal.exitCode.map { "\n退出码 \($0)" } ?? "")
            }
            return text?.text ?? diff?.unifiedDiff
        }
    }

    let type: String
    var itemId, text, message, title, path, kind, status, stopReason, requestId, optionId: String?
    var content: [Block]?
    var durationMs, usedTokens, contextWindow: Int64?
    var usage: Usage?
    var entries: [PlanStep]?
    var dismissed, byPolicy: Bool?
    var questions: [Question]?
    var answers: [Answer]?
    private var input: InputValue?
    var output: Output?
    var inputText: String? { input?.formatted }

    enum Keys: CodingKey {
        case type, itemId, text, message, title, path, kind, status, stopReason, requestId, optionId
        case content, durationMs, usage, input, output, entries, dismissed, byPolicy, questions, answers
        case usedTokens, contextWindow, unifiedDiff
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        type = try fields.decode(String.self, forKey: .type)
        // A future event can reuse field names with a different shape.
        func read<T: Decodable>(_ key: Keys) -> T? { try? fields.decode(T.self, forKey: key) }
        itemId = read(.itemId)
        requestId = read(.requestId)
        title = read(.title)
        switch type {
        case "turnStarted": content = try fields.decode([Block].self, forKey: .content)
        case "messageDelta", "reasoningDelta": text = try fields.decode(String.self, forKey: .text)
        case "error", "notice": message = read(.message)
        case "toolCallStarted": kind = read(.kind); input = read(.input)
        case "toolCallUpdated": status = read(.status); output = read(.output)
        case "fileChanged": path = read(.path); text = read(.unifiedDiff)
        case "reasoningDone": durationMs = read(.durationMs)
        case "turnCompleted":
            durationMs = read(.durationMs)
            usage = read(.usage)
            stopReason = read(.stopReason)
        case "permissionResolved": optionId = read(.optionId); byPolicy = read(.byPolicy)
        case "planUpdated": entries = read(.entries)
        case "contextUpdated": usedTokens = read(.usedTokens); contextWindow = read(.contextWindow)
        case "questionRequested": questions = read(.questions)
        case "questionResolved": dismissed = read(.dismissed); answers = read(.answers)
        default: break
        }
    }

    var duration: String? {
        durationMs.map { String(format: "%.1f 秒", Double($0) / 1000) }
    }
}

struct Transcript {
    struct Row: Identifiable {
        enum Role { case user, agent, reasoning, tool, file, activity, error, notice, footer, question }
        let id: Int64
        let role: Role
        var text: String
        var time: Int64?
        var title, kind, input, status, itemId, requestId: String?
        var images: [Block.Picture] = []
        var collapsible: Bool { [.reasoning, .tool, .file, .activity].contains(role) }
        var running: Bool { status == "pending" || status == "inProgress" }
        var category: String {
            switch role {
            case .reasoning: "思考"
            case .file: "改动"
            case .activity: "审批"
            default: ["execute": "命令", "read": "读取", "edit": "编辑", "search": "搜索",
                      "fetch": "请求", "move": "移动", "delete": "删除"][kind ?? ""] ?? "工具"
            }
        }
    }

    struct Group: Identifiable {
        let id: Int64
        var rows: [Row]
        var failed: Bool { rows.contains { $0.status == "failed" } }
        func summary(active: Bool) -> String {
            if active, let index = rows.lastIndex(where: \.running) {
                let current = rows[index]
                return "正在\(current.category) · 第 \(index + 1) 步"
            }
            var counts: [String: Int] = [:]
            var order: [String] = []
            for row in rows {
                if counts[row.category] == nil { order.append(row.category) }
                counts[row.category, default: 0] += 1
            }
            let labels = order.map { "\($0) \(counts[$0] ?? 0)" }.joined(separator: " · ")
            return "\(rows.count) 步 · " + labels + (failed ? " · 有失败" : "")
        }
    }

    let taskId: String
    init(taskId: String) { self.taskId = taskId }
    private(set) var cursor: Int64 = 0
    private(set) var rows: [Row] = []
    private(set) var plan: [PlanStep] = []
    private(set) var context: String?
    private var indices: [String: Int] = [:]
    private var questions: [String: [Question]] = [:]
    private var permissions: [String: String] = [:]
    private var hiddenTools = Set<Int64>()
    private var turnQuestions: [Question] = []
    private var trimmedReplies: [Int64: String] = [:]
    private var turnStart = 0
    private var time: Int64?

    func groups(compact: Bool) -> [Group] {
        var groups: [Group] = []
        for var row in rows where !hiddenTools.contains(row.id) {
            if let trimmed = trimmedReplies[row.id] {
                guard !trimmed.isEmpty else { continue }
                row.text = trimmed
            }
            if compact, row.collapsible, groups.last?.rows.first?.collapsible == true {
                groups[groups.count - 1].rows.append(row)
            } else {
                groups.append(Group(id: row.id, rows: [row]))
            }
        }
        return groups
    }

    mutating func append(_ events: [Envelope]) {
        for frame in events.sorted(by: { $0.seq < $1.seq })
            where frame.taskId == taskId && frame.seq > cursor {
            cursor = frame.seq
            time = frame.ts
            let event = frame.event
            let item = event.itemId ?? ""
            let request = event.requestId ?? ""
            let toolKey = "tool/" + item
            switch event.type {
            case "turnStarted":
                indices.removeAll()
                turnQuestions.removeAll()
                turnStart = rows.count
                plan = []
                let blocks = event.content ?? []
                let text = blocks.compactMap { $0.text?.text ?? $0.fileRef?.path }.joined(separator: "\n")
                add(.user, text, images: blocks.compactMap(\.image))
            case "messageDelta", "reasoningDelta":
                let key = event.type + "/" + item
                if let index = indices[key] {
                    rows[index].text += event.text ?? ""
                    if !turnQuestions.isEmpty { trimmedReplies.removeValue(forKey: rows[index].id) }
                } else {
                    indices[key] = rows.count
                    let reasoning = event.type == "reasoningDelta"
                    add(reasoning ? .reasoning : .agent, event.text ?? "", title: reasoning ? "思考过程" : nil,
                        status: reasoning ? "inProgress" : nil)
                }
            case "messageDone":
                if !turnQuestions.isEmpty, let index = indices["messageDelta/" + item] {
                    trimFallback(at: index)
                }
            case "reasoningDone":
                if let index = indices["reasoningDelta/" + item] {
                    rows[index].status = "completed"
                    rows[index].title = "思考过程" + (event.duration.map { " · " + $0 } ?? "")
                }
            case "toolCallStarted":
                indices[toolKey] = rows.count
                add(.tool, "", title: event.title ?? "工具调用", status: "pending")
                rows[rows.count - 1].kind = event.kind
                rows[rows.count - 1].input = event.inputText
                rows[rows.count - 1].itemId = event.itemId
            case "toolCallUpdated":
                if let index = indices[toolKey] {
                    if let title = event.title { rows[index].title = title }
                    if let value = event.output?.value { rows[index].text = value }
                    rows[index].status = event.status
                }
            case "fileChanged":
                add(.file, event.text ?? "", title: event.path)
            case "turnCompleted":
                finish(event.stopReason == "error")
                let end = ["cancelled": "已停止", "maxTokens": "达到上限", "refusal": "已拒绝",
                           "error": "本轮失败"][event.stopReason ?? ""] ?? "本轮完成"
                let usage = event.usage.map { "\($0.input.formatted()) → \($0.output.formatted()) tokens" }
                add(.footer, [end, event.duration, usage].compactMap { $0 }.joined(separator: " · "))
            case "permissionRequested": permissions[request] = event.title
            case "permissionResolved":
                let title = permissions.removeValue(forKey: request) ?? "审批"
                let result = event.byPolicy == true ? "按策略处理" : "已处理"
                add(.activity, event.optionId ?? "", title: result + " · " + title)
            case "questionRequested":
                questions[request] = event.questions
                turnQuestions += event.questions ?? []
                for index in turnStart..<rows.count where rows[index].role == .agent { trimFallback(at: index) }
                if !item.isEmpty, let index = indices[toolKey] {
                    let name = rows[index].title?.trimmingCharacters(in: .whitespaces).lowercased() ?? ""
                    if ["ask_question", "run ask_question", "askuserquestion"].contains(name)
                        || name.hasPrefix("askuserquestion:") {
                        hiddenTools.insert(rows[index].id)
                    }
                }
            case "questionResolved":
                let items = questions.removeValue(forKey: request) ?? []
                let summary = items.map { question in
                    let answer = event.answers?.first { $0.questionId == question.id }
                    let values = (answer?.selectedLabels ?? []) + [answer?.customText].compactMap { $0 }
                    return question.prompt + "\n" + (question.isSecret ? "••••" : values.joined(separator: "、"))
                }
                add(.question, event.dismissed == true ? "已跳过问卷" : (["已回答"] + summary).joined(separator: "\n"))
            case "contextUpdated":
                if let used = event.usedTokens, let total = event.contextWindow, total > 0 {
                    context = "上下文 \(Int(Double(used) / Double(total) * 100))%"
                }
            case "planUpdated": plan = event.entries ?? []
            case "error": finish(true); add(.error, event.message ?? "任务失败")
            case "notice": add(.notice, event.message ?? "")
            default: break
            }
        }
    }

    // Preserve the original stream. Strip only trailing numbered options matching a card in this turn.
    private mutating func trimFallback(at index: Int) {
        let row = rows[index]
        guard row.text.contains("[") else { return }
        func normalize(_ value: String) -> String {
            value.lowercased()
                .replacingOccurrences(of: #"[(（](recommended|推荐)[)）]|^\s*(?:q?\d+[.)、]|[-*•])\s*|[*_`]"#,
                                      with: "", options: .regularExpression)
                .split(whereSeparator: \.isWhitespace).joined(separator: " ")
        }
        let labels = Set(turnQuestions.flatMap { $0.options.map { normalize($0.label) } })
        let prompts = Set(turnQuestions.map { normalize($0.prompt) })
        var lines = row.text.components(separatedBy: "\n")
        var matched = false
        while let line = lines.last {
            if let prefix = line.range(of: #"^\s*(?:[-*•+]\s*)?\[\d+\]\s*"#, options: .regularExpression),
               labels.contains(normalize(String(line[prefix.upperBound...]))) {
                matched = true
            } else if !line.trimmingCharacters(in: .whitespaces).isEmpty && !(matched && prompts.contains(normalize(line))) {
                break
            }
            lines.removeLast()
        }
        if matched { trimmedReplies[row.id] = lines.joined(separator: "\n") }
    }

    private mutating func finish(_ failed: Bool) {
        if !turnQuestions.isEmpty {
            for index in turnStart..<rows.count where rows[index].role == .agent { trimFallback(at: index) }
        }
        for index in turnStart..<rows.count where rows[index].running {
            rows[index].status = failed ? "failed" : "completed"
        }
    }

    private mutating func add(_ role: Row.Role, _ text: String, title: String? = nil,
                              status: String? = nil, images: [Block.Picture] = []) {
        rows.append(Row(id: cursor, role: role, text: text, time: time, title: title, status: status, images: images))
    }

    mutating func demo(_ role: Row.Role, _ text: String, title: String? = nil, images: [Block.Picture] = []) {
        cursor += 1
        time = Int64(Date.now.timeIntervalSince1970 * 1000)
        add(role, text, title: title, images: images)
    }
}
