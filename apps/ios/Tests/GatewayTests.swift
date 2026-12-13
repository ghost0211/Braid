import XCTest
@testable import Braid

private final class Fixture: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let url = request.url!
        let result: String
        var status = 200
        switch url.path {
        case "/api/v1/pair/exchange":
            XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
            XCTAssertEqual(request.httpMethod, "POST")
            var bytes = request.httpBody ?? Data()
            if let stream = request.httpBodyStream {
                stream.open()
                defer { stream.close() }
                var buffer = [UInt8](repeating: 0, count: 1024)
                let count = stream.read(&buffer, maxLength: 1024)
                if count > 0 { bytes = Data(buffer.prefix(count)) }
            }
            let body = try? JSONDecoder().decode([String: String].self, from: bytes)
            XCTAssertEqual(body?["platform"], "ios")
            XCTAssertEqual(body?["deviceName"], "iPhone")
            XCTAssertEqual(body?["code"], "TEST+123")
            result = #"{"hostName":"Mac","accessToken":"fixture","protocolVersion":"1"}"#
        case "/api/v1/tasks/a/events":
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer fixture")
            if url.query == "afterSeq=0&limit=1000" {
                result = """
                {"events":[
                  {"taskId":"a","seq":1,"event":{"type":"turnStarted","content":[{"text":{"text":"开始"}}]}},
                  {"taskId":"a","seq":2,"event":{"type":"messageDelta","itemId":"x","text":"测"}}
                ],"hasMore":true,"lastSeq":5}
                """
            } else {
                XCTAssertEqual(url.query, "afterSeq=2&limit=1000")
                result = """
                {"events":[
                  {"taskId":"a","seq":5,"event":{"type":"messageDelta","itemId":"x","text":"试"}},
                  {"taskId":"a","seq":3,"event":{"type":"futureEvent","title":42}},
                  {"taskId":"a","seq":4,"event":{"type":"reasoningDelta","itemId":"x","text":"推理"}},
                  {"taskId":"a","seq":2,"event":{"type":"messageDelta","itemId":"x","text":"测"}},
                  {"taskId":"b","seq":9,"event":{"type":"error","message":"无关"}}
                ],"hasMore":false,"lastSeq":5}
                """
            }
        case "/api/v1/tasks/stale/events": result = #"{"events":[],"hasMore":true}"#
        default: status = 401; result = "{}"
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(result.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

final class GatewayTests: XCTestCase {
    private let url = URL(string: "http://100.88.12.34:7433")!
    private var transport: URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Fixture.self]
        return URLSession(configuration: config)
    }

    func testPairAndKeychainRoundTrip() async throws {
        let link = URL(string: "braid://pair?v=1&url=http%3A%2F%2F100.88.12.34%3A7433&code=TEST%2B123")!
        let pair = try Pairing(link: link)
        XCTAssertEqual(pair.url, url)
        let receipt = try await Gateway.exchange(pair, device: "iPhone", transport: transport)
        let vault = Vault(account: UUID().uuidString)
        try vault.save(receipt)
        defer { try? vault.clear() }
        XCTAssertEqual(try vault.read()?.accessToken, "fixture")
        XCTAssertEqual(try vault.read()?.url, url)
        try vault.clear()
        XCTAssertNil(try vault.read())
    }

    func testRejectsInvalidAddressesAndLinks() {
        for address in ["http://example.org", "http://100.63.0.1", "http://100.128.1.2", "https://user@host",
                        "https://host?token=foo", "https://host/#x", "file:///tmp"] {
            XCTAssertThrowsError(try Pairing(address: address, code: "x"))
        }
        for query in ["v=2&code=x", "v=1&code=a&code=b", "v=1&code="] {
            XCTAssertThrowsError(try Pairing(link: URL(string: "braid://pair?url=https%3A%2F%2Fhost&" + query)!))
        }
    }

    func testAuthenticatedRequestsAndContentBlocks() throws {
        let api = Gateway(base: URL(string: "https://example.org/prefix/")!, token: "fixture")
        let ws = try api.request([], socket: true)
        XCTAssertEqual(ws.url?.absoluteString, "wss://example.org/prefix/ws/v1/events")
        XCTAssertEqual(ws.value(forHTTPHeaderField: "Authorization"), "Bearer fixture")
        let post = try api.request(["tasks", "a:b/c", "prompt"], body: JSONEncoder().encode(Prompt(content: [Block("你好")])))
        XCTAssertEqual(post.url?.absoluteString, "https://example.org/prefix/api/v1/tasks/a%3Ab%2Fc/prompt")
        XCTAssertEqual(post.httpMethod, "POST")
        XCTAssertEqual(String(decoding: try XCTUnwrap(post.httpBody), as: UTF8.self),
                       #"{"content":[{"text":{"text":"你好"}}]}"#)
    }

    func testCatchUpAndDuplicateWebSocketFrame() async throws {
        let api = Gateway(base: url, token: "fixture", transport: transport)
        var state = try await api.catchUp(Transcript(taskId: "a"))
        let frame = #"{"type":"taskEvent","envelope":{"taskId":"a","seq":5,"event":{"type":"messageDelta","itemId":"x","text":"试"}}}"#
        let live = try JSONDecoder().decode(Gateway.Frame.self, from: Data(frame.utf8))
        state.append([try XCTUnwrap(live.envelope)])
        XCTAssertEqual(state.cursor, 5)
        XCTAssertEqual(state.rows.map(\.text), ["开始", "测试", "推理"])
    }

    func testNonAdvancingPageAndRevocation() async throws {
        let api = Gateway(base: url, token: "fixture", transport: transport)
        do {
            _ = try await api.catchUp(Transcript(taskId: "stale"))
            XCTFail("Missing pagination guard")
        } catch GatewayError.invalidResponse {}
        do {
            try await api.post(["devices", "self", "revoke"])
            XCTFail("Expected HTTP 401")
        } catch GatewayError.revoked {}
    }

    @MainActor
    func testDemoWorkflow() async throws {
        let workspace = Workspace(nil)
        let item = try XCTUnwrap(workspace.approvals.first)
        workspace.selected = item.taskId
        await workspace.respond(item, try XCTUnwrap(item.options.last))
        XCTAssertTrue(workspace.approvals.isEmpty)
        let created = await workspace.create(NewSession(workspaceId: "demo", provider: "codex",
                                                       initialPrompt: [Block("新建")], useWorktree: false))
        XCTAssertTrue(created)
        let id = try XCTUnwrap(workspace.selected)
        let sent = await workspace.send("继续", to: id)
        XCTAssertTrue(sent)
        workspace.selected = item.taskId
        workspace.selected = id
        XCTAssertEqual(workspace.transcript?.rows.filter { $0.role == .user }.map(\.text), ["新建", "继续"])
    }
}
