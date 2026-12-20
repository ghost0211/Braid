import XCTest
@testable import Braid

final class MobileTests: XCTestCase {
    func testMarkdownLayoutAndLinkPolicy() {
        let code = String(repeating: "`", count: 3)
        let body = """
        ## 结论

        > 第一行
        > 第二行

        - **通过**
          1. 详情

        | 名称 | 值 |
        | --- | --- |
        | Swift | 1 |

        \(code)swift
        let a = "**code**"
        \(code)
        ---
        """
        XCTAssertEqual(MarkdownBlock.parse(body), [
            .heading(2, "结论"), .quote("第一行\n第二行"), .list(0,"•","**通过**"), .list(1,"1.","详情"),
            .table([["名称","值"],["Swift","1"]]), .code("swift", #"let a = "**code**""#), .divider
        ])
        let rich = MarkdownBlock.inline("**重点** [安全](https://example.org) [其他](braid://pair) ~~删除~~ `code`")
        XCTAssertEqual(String(rich.characters), "重点 安全 其他 删除 code")
        XCTAssertEqual(rich.runs.compactMap(\.link).map(\.absoluteString), ["https://example.org"])
        XCTAssertTrue(rich.runs.contains { $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true })
        XCTAssertTrue(rich.runs.contains { $0.inlinePresentationIntent?.contains(.strikethrough) == true })
        XCTAssertEqual(MarkdownBlock.parse(code + "sh\nhello"), [.code("sh", "hello")])
    }

    func testTranscriptCollapsesProcessAcrossPagesAndKeepsErrors() throws {
        let events = [
            #"{"type":"turnStarted","content":[{"text":{"text":"工作"}}]}"#,
            #"{"type":"reasoningDelta","itemId":"r","text":"前"}"#,
            #"{"type":"toolCallStarted","itemId":"a","kind":"execute","title":"测试","input":{"command":"swift test"}}"#,
            #"{"type":"reasoningDelta","itemId":"r","text":"后"}"#,
            #"{"type":"toolCallUpdated","itemId":"a","status":"failed","output":{"terminal":{"output":"failure","exitCode":1}}}"#,
            #"{"type":"fileChanged","path":"文件.swift","unifiedDiff":"+let a"}"#,
            #"{"type":"error","message":"错误"}"#,
            #"{"type":"messageDelta","itemId":"m","text":"**结果**"}"#,
            #"{"type":"turnCompleted","durationMs":1200,"usage":{"input":21,"output":3}}"#
        ]
        var t = Transcript(taskId: "task")
        let frames = try decode(events)
        t.append(Array(frames.prefix(3)))
        t.append(Array(frames.dropFirst(2)))
        let groups = t.groups(compact: true)
        XCTAssertEqual(groups.count, 5)
        XCTAssertEqual(groups[1].rows.map(\.role), [.reasoning, .tool, .file])
        XCTAssertEqual(groups[1].rows.first?.text, "前后")
        XCTAssertTrue(groups[1].failed)
        XCTAssertTrue(groups[1].rows[1].input?.contains("swift test") == true)
        XCTAssertTrue(groups[1].rows[1].text.contains("退出码 1"))
        XCTAssertFalse(groups[1].rows.contains(where: \.running))
        XCTAssertEqual(groups[2].rows.first?.role, .error)
        XCTAssertEqual(t.groups(compact: false).count, 7)
        XCTAssertTrue(t.rows.last?.text.contains("21 → 3") == true)
    }

    private func decode(_ events: [String]) throws -> [Envelope] {
        try events.enumerated().map { index, value in
            let raw = #"{"taskId":"task","seq":\#(index + 1),"event":\#(value)}"#
            return try JSONDecoder().decode(Envelope.self, from: Data(raw.utf8))
        }
    }

    @MainActor
    func testProjectGroupingAndHostFilter() {
        let w = Workspace(nil)
        let groups = w.projectGroups(query: "", filter: "全部")
        XCTAssertEqual(groups.map(\.title), ["Braid", "Braid"])
        XCTAssertEqual(groups.map(\.hostLabel), ["服务端本地", "SSH · devbox"])
        XCTAssertEqual(w.projectGroups(query: "devbox", filter: "全部").count, 1)
        XCTAssertEqual(w.matchingProviders(w.projects[1]).map(\.id), ["ssh:lab:agy"])
        w.projects.append(Project(id: "empty", name: "空项目"))
        XCTAssertEqual(w.projectGroups(query: "", filter: "全部").last?.sessions.count, 0)
        let legacy = Session(id: "x", workspaceId: "__scratch__", title: "A",
            provider: "ssh:01M97EB0C39YBN3GB0MGPJND1H:codex", status: "idle", approvalPolicy: "ask", updatedAt: 0)
        let group = ProjectGroup(nil, providers: [], session: legacy)
        XCTAssertEqual(group.label, "自由会话 · SSH")
    }

    func testQuestionSelectionAndSecretTranscript() throws {
        var draft = FormDraft()
        let question = Question(id: "q", prompt: "选一个", options: [.init(id: "a", label: "A"), .init(id: "b", label: "B")], allowOther: true)
        XCTAssertNil(draft.answers(for: [question]))
        draft.choose("a", for: question)
        draft.choose("b", for: question)
        XCTAssertEqual(draft.answers(for: [question])?.first?.selectedLabels, ["B"])
        draft.choose(nil, for: question)
        XCTAssertNil(draft.answers(for: [question]))
        draft.text["q"] = "C"
        XCTAssertEqual(draft.answers(for: [question])?.first?.customText, "C")
        var transcript = Transcript(taskId: "task")
        transcript.append(try decode([
            #"{"type":"toolCallStarted","title":"AskUserQuestion","itemId":"x"}"#,
            #"{"type":"questionRequested","requestId":"a","itemId":"x","questions":[{"id":"q","prompt":"密码","isSecret":true,"options":[],"multiSelect":false,"allowOther":false}]}"#,
            #"{"type":"questionResolved","requestId":"a","answers":[{"questionId":"q","selectedLabels":[],"selectedOptionIds":[],"customText":"secret-value"}]}"#
        ]))
        XCTAssertEqual(transcript.groups(compact: true).count, 1)
        XCTAssertFalse(transcript.rows.last?.text.contains("secret-value") == true)
        XCTAssertTrue(transcript.rows.last?.text.contains("••••") == true)
    }

    @MainActor
    func testActionsAndQuestionnaire() async throws {
        let workspace = Workspace(nil)
        let session = try XCTUnwrap(workspace.sessions.first)
        await workspace.patch(session, TaskPatch(title: "新标题", pinned: true))
        XCTAssertEqual(workspace.sessions.first?.title, "新标题")
        XCTAssertEqual(workspace.sessions.first?.pinned, true)
        let q = try XCTUnwrap(workspace.questions.first)
        await workspace.answer(q, QuestionResponse(answers: [], dismissed: true))
        XCTAssertTrue(workspace.questions.isEmpty)
        await workspace.delete(session)
        XCTAssertFalse(workspace.sessions.contains { $0.id == session.id })
    }

    func testMatchingQuestionTailPreservesExplanations() throws {
        var log = Transcript(taskId: "task")
        log.append(try decode([
            #"{"type":"messageDelta","itemId":"a","text":"选择构建方式。\n**选哪个？**\n[1] 发布（推荐）"}"#,
            #"{"type":"messageDelta","itemId":"b","text":"[1] 发布\n保留解释。"}"#,
            #"{"type":"questionRequested","requestId":"q","questions":[{"id":"1","prompt":"选哪个？","options":[{"id":"release","label":"发布","recommended":true}],"multiSelect":false,"allowOther":false,"isSecret":false}]}"#
        ]))
        XCTAssertEqual(log.groups(compact: true).flatMap(\.rows).map(\.text), ["选择构建方式。", "[1] 发布\n保留解释。"])
    }

    func testLongTranscriptWithRepeatedPages() throws {
        var log = Transcript(taskId: "task")
        let frames = try decode((0..<1500).flatMap { i in [
            #"{"type":"turnStarted","content":[{"text":{"text":"问题"}}]}"#,
            #"{"type":"reasoningDelta","itemId":"r","text":"思考"}"#,
            #"{"type":"toolCallStarted","itemId":"tool","title":"搜索"}"#,
            #"{"type":"messageDelta","itemId":"m","text":"第\#(i)条回复"}"#,
            #"{"type":"turnCompleted","durationMs":40}"#
        ] })
        for offset in stride(from: 0, to: frames.count, by: 999) {
            log.append(Array(frames.dropFirst(offset).prefix(1000)))
        }
        XCTAssertEqual(log.cursor, 7500)
        XCTAssertEqual(log.groups(compact: true).count, 6000)
        XCTAssertEqual(log.rows.dropLast().last?.text, "第1499条回复")
    }

    func testImageBlockAndNewTaskRequest() throws {
        let image = Block(image: Block.Picture(mimeType: "image/jpeg", dataBase64: "AAA="))
        let input = NewSession(workspaceId: "ws", provider: "ssh:dev:agy", initialPrompt: [image],
            useWorktree: true, approvalPolicy: "autoEdit", model: "example", effort: "high", baseBranch: "develop")
        let data = try JSONEncoder().encode(input)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(json["baseBranch"] as? String, "develop")
        XCTAssertEqual(json["approvalPolicy"] as? String, "autoEdit")
        let blocks = try XCTUnwrap(json["initialPrompt"] as? [[String: [String: String]]])
        XCTAssertEqual(blocks.first?["image"]?["dataBase64"], "AAA=")
    }
}
