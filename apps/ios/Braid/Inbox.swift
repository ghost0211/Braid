import SwiftUI

struct Inbox: View {
    let workspace: Workspace
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                PendingItems(workspace: workspace, taskID: nil)
            }
            .overlay {
                if workspace.pendingCount == 0 { ContentUnavailableView("暂无待办", systemImage: "checkmark.circle") }
            }
            .navigationTitle("待办")
            .toolbar { Button("完成") { dismiss() } }
        }.workspaceErrors(workspace)
    }
}

struct PendingItems: View {
    let workspace: Workspace
    let taskID: String?

    var body: some View {
        ForEach(workspace.approvals.filter { taskID == nil || taskID == $0.taskId }) { item in
            ApprovalView(workspace: workspace, item: item)
                .padding(.horizontal, 12).overlay(alignment: .leading) { Capsule().fill(.orange).frame(width: 3) }
        }
        ForEach(workspace.questions.filter { taskID == nil || taskID == $0.taskId }) { form in
            QuestionCard(workspace: workspace, form: form)
                .padding(.horizontal, 12).overlay(alignment: .leading) { Capsule().fill(.indigo).frame(width: 3) }
        }
    }
}

struct FormDraft {
    var selection: [String: Set<String>] = [:]
    var other = Set<String>()
    var text: [String: String] = [:]

    mutating func choose(_ option: String?, for question: Question) {
        let id = question.id
        if !question.multiSelect {
            selection[id] = []
            other.remove(id)
        }
        if let option {
            if selection[id]?.contains(option) == true { selection[id]?.remove(option) }
            else { selection[id, default: []].insert(option) }
        } else if other.contains(id) { other.remove(id) }
        else { other.insert(id) }
    }

    func answers(for questions: [Question]) -> [Answer]? {
        var result: [Answer] = []
        for question in questions {
            let options = question.options.filter { selection[question.id]?.contains($0.id) == true }
            let custom = question.options.isEmpty || other.contains(question.id)
            let value = text[question.id] ?? ""
            if custom && value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return nil }
            if !custom && options.isEmpty { return nil }
            result.append(Answer(questionId: question.id, selectedOptionIds: options.map(\.id),
                                 selectedLabels: options.map(\.label), customText: custom ? value : nil))
        }
        return result.isEmpty ? nil : result
    }
}

struct QuestionCard: View {
    let workspace: Workspace
    let form: Questionnaire
    @State private var draft = FormDraft()

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Label(form.taskTitle, systemImage: "questionmark.bubble").foregroundStyle(.indigo).font(.subheadline)
            if let title = form.title { Text(title).font(.headline) }
            ForEach(form.questions) { question in
                VStack(alignment: .leading, spacing: 10) {
                    if let header = question.header { Text(header).font(.caption).foregroundStyle(.secondary) }
                    Text(question.prompt).fontWeight(.medium)
                    ForEach(question.options) { option in
                        choice(question, option, draft.selection[question.id]?.contains(option.id) == true)
                    }
                    if question.allowOther && !question.options.isEmpty {
                        choice(question, nil, draft.other.contains(question.id))
                    }
                    if question.options.isEmpty || draft.other.contains(question.id) {
                        let binding = Binding(get: { draft.text[question.id] ?? "" }, set: { draft.text[question.id] = $0 })
                        if question.isSecret {
                            SecureField("输入回答", text: binding).textFieldStyle(.roundedBorder)
                        } else {
                            TextField("输入回答", text: binding, axis: .vertical).textFieldStyle(.roundedBorder)
                        }
                    }
                }
            }
            HStack {
                Button("跳过") {
                    Task { await workspace.answer(form, QuestionResponse(answers: [], dismissed: true)) }
                }.buttonStyle(.bordered)
                Spacer()
                let answers = draft.answers(for: form.questions)
                Button("提交答案") {
                    if let answers { Task { await workspace.answer(form, QuestionResponse(answers: answers, dismissed: false)) } }
                }.buttonStyle(.borderedProminent).disabled(answers == nil)
            }
        }.disabled(workspace.working).padding(.vertical, 8)
    }

    private func choice(_ question: Question, _ option: Question.Option?, _ selected: Bool) -> some View {
        Button { draft.choose(option?.id, for: question) } label: {
            HStack(alignment: .top) {
                Image(systemName: question.multiSelect ? (selected ? "checkmark.square.fill" : "square")
                     : (selected ? "largecircle.fill.circle" : "circle"))
                    .foregroundStyle(selected ? Color.indigo : .secondary)
                VStack(alignment: .leading, spacing: 4) {
                    Text(option?.label ?? "其他")
                    if let detail = option?.description { Text(detail).font(.caption).foregroundStyle(.secondary) }
                }
                Spacer()
                if option?.recommended == true { Text("推荐").font(.caption).foregroundStyle(.indigo) }
            }.padding(.vertical, 4).contentShape(Rectangle())
        }.buttonStyle(.plain)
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
