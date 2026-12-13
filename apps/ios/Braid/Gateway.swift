import Foundation

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct Gateway {
    struct Frame: Decodable {
        let type: String
        var envelope: Envelope?
        var task: Session?
    }

    static let defaultTransport = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)
    let base: URL
    var token: String?
    var transport = Gateway.defaultTransport

    static func exchange(_ input: Pairing, device: String, transport: URLSession = defaultTransport) async throws -> Connection {
        struct Exchange: Encodable {
            let code, deviceName: String
            let platform = "ios"
            let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String
        }
        struct Receipt: Decodable {
            let hostName, accessToken, protocolVersion: String
        }
        let api = Gateway(base: input.url, transport: transport)
        let payload = Exchange(code: input.code, deviceName: String(device.prefix(64)))
        let receipt: Receipt = try await api.fetch(["pair", "exchange"], body: JSONEncoder().encode(payload))
        guard receipt.protocolVersion == "1" else { throw GatewayError.version }
        guard !receipt.accessToken.isEmpty else { throw GatewayError.invalidResponse }
        return Connection(url: input.url, hostName: receipt.hostName, accessToken: receipt.accessToken)
    }

    func request(_ path: [String], query: [URLQueryItem] = [], body: Data? = nil,
                 socket: Bool = false) throws -> URLRequest {
        guard var components = URLComponents(url: base, resolvingAgainstBaseURL: false)
        else { throw GatewayError.address }
        if socket { components.scheme = components.scheme == "https" ? "wss" : "ws" }
        if components.percentEncodedPath.hasSuffix("/") { components.percentEncodedPath.removeLast() }
        components.percentEncodedPath += socket ? "/ws/v1/events" : "/api/v1"
        for segment in path {
            guard !segment.isEmpty, segment != ".", segment != "..",
                  let encoded = segment.addingPercentEncoding(withAllowedCharacters: .alphanumerics)
            else { throw GatewayError.address }
            components.percentEncodedPath += "/" + encoded
        }
        if !query.isEmpty {
            components.queryItems = query
            components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        guard let url = components.url else { throw GatewayError.address }
        var request = URLRequest(url: url, timeoutInterval: socket ? 60 : 20)
        if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
        if let body {
            request.httpMethod = "POST"
            if !body.isEmpty {
                request.httpBody = body
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            }
        }
        return request
    }

    private func response(_ request: URLRequest) async throws -> Data {
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await transport.data(for: request)
        } catch let error as URLError where error.code == .appTransportSecurityRequiresSecureConnection {
            throw GatewayError.transportSecurity
        }
        guard let http = response as? HTTPURLResponse else { throw GatewayError.invalidResponse }
        if http.statusCode == 401 { throw token == nil ? GatewayError.code : GatewayError.revoked }
        guard (200...299).contains(http.statusCode) else { throw GatewayError.http(http.statusCode) }
        return data
    }

    func fetch<T: Decodable>(_ path: [String], query: [URLQueryItem] = [], body: Data? = nil) async throws -> T {
        let data = try await response(request(path, query: query, body: body))
        return try JSONDecoder().decode(T.self, from: data)
    }

    func post(_ path: [String], body: Data = Data()) async throws {
        _ = try await response(request(path, body: body))
    }

    func patch(_ id: String, _ changes: TaskPatch) async throws -> Session {
        var request = try request(["tasks", id], body: JSONEncoder().encode(changes))
        request.httpMethod = "PATCH"
        return try JSONDecoder().decode(Session.self, from: await response(request))
    }

    func deleteTask(_ id: String) async throws {
        var request = try request(["tasks", id])
        request.httpMethod = "DELETE"
        _ = try await response(request)
    }

    func pendingQuestions() async throws -> [Questionnaire] {
        do { return Questionnaire.distinct(try await fetch(["questions", "pending"])) }
        catch GatewayError.http(404), GatewayError.http(501) { return [] }
    }

    func catchUp(_ original: Transcript) async throws -> Transcript {
        var transcript = original
        while true {
            try Task.checkCancellation()
            let before = transcript.cursor
            let page: EventPage = try await fetch(["tasks", transcript.taskId, "events"],
                query: [.init(name: "afterSeq", value: String(before)), .init(name: "limit", value: "1000")])
            transcript.append(page.events)
            if !page.hasMore { return transcript }
            guard transcript.cursor > before else { throw GatewayError.invalidResponse }
        }
    }

    func listen(taskID: String?, receive: @MainActor (Frame) async throws -> Void) async throws {
        let socket = transport.webSocketTask(with: try request([], socket: true))
        socket.resume()
        defer { socket.cancel(with: .goingAway, reason: nil) }
        let heartbeat = Task {
            while !Task.isCancelled {
                try await Task.sleep(for: .seconds(25))
                do {
                    try await socket.send(.string(#"{"type":"ping"}"#))
                } catch {
                    socket.cancel(with: .goingAway, reason: nil)
                    return
                }
            }
        }
        defer { heartbeat.cancel() }
        try await withTaskCancellationHandler {
            do {
                struct Subscription: Encodable {
                    let type = "subscribe"
                    let taskIds: [String]
                }
                let subscribe = try JSONEncoder().encode(Subscription(taskIds: taskID.map { [$0] } ?? []))
                try await socket.send(.string(String(decoding: subscribe, as: UTF8.self)))
                while !Task.isCancelled {
                    let data: Data
                    switch try await socket.receive() {
                    case .data(let bytes): data = bytes
                    case .string(let text): data = Data(text.utf8)
                    @unknown default: continue
                    }
                    try Task.checkCancellation()
                    let frame = try JSONDecoder().decode(Frame.self, from: data)
                    try await receive(frame)
                }
            } catch {
                if socket.closeCode.rawValue == 4401 || (socket.response as? HTTPURLResponse)?.statusCode == 401 {
                    throw GatewayError.revoked
                }
                throw error
            }
        } onCancel: {
            socket.cancel(with: .goingAway, reason: nil)
        }
    }
}
