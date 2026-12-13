import Network
import XCTest
@testable import Braid

final class SocketTests: XCTestCase {
    func testLoopbackHandshakeAndSubscription() async throws {
        let queue = DispatchQueue(label: "BraidTests.loopback")
        let ready = expectation(description: "WebSocket server ready")
        let received = expectation(description: "Live event received")
        let options = NWProtocolWebSocket.Options()
        options.setClientRequestHandler(queue) { _, headers in
            XCTAssertTrue(headers.contains { $0.name.lowercased() == "authorization" && $0.value == "Bearer fixture" })
            return .init(status: .accept, subprotocol: nil)
        }
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        parameters.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
        let server = try NWListener(using: parameters)
        defer { server.cancel() }
        server.stateUpdateHandler = { if case .ready = $0 { ready.fulfill() } }
        server.newConnectionHandler = { connection in
            connection.start(queue: queue)
            connection.receiveMessage { bytes, _, _, error in
                XCTAssertNil(error)
                struct Subscription: Decodable { let type: String; let taskIds: [String] }
                let subscription = try? JSONDecoder().decode(Subscription.self, from: bytes ?? Data())
                XCTAssertEqual(subscription?.type, "subscribe")
                XCTAssertEqual(subscription?.taskIds, ["a"])
                let frame = #"{"type":"taskEvent","envelope":{"taskId":"a","seq":1,"event":{"type":"notice","message":"ready"}}}"#
                let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
                let context = NWConnection.ContentContext(identifier: "event", metadata: [metadata])
                connection.send(content: Data(frame.utf8), contentContext: context, isComplete: true,
                                completion: .contentProcessed { _ in connection.cancel() })
            }
        }
        server.start(queue: queue)
        await fulfillment(of: [ready], timeout: 5)
        let port = try XCTUnwrap(server.port)
        let url = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port.rawValue)"))
        let api = Gateway(base: url, token: "fixture")
        let listener = Task {
            try await api.listen(taskID: "a") { frame in
                XCTAssertEqual(frame.envelope?.event.message, "ready")
                received.fulfill()
            }
        }
        defer { listener.cancel() }
        await fulfillment(of: [received], timeout: 8)
    }
}
