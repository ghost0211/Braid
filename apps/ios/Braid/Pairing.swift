import Foundation
import Security

enum GatewayError: LocalizedError {
    case address, transportSecurity, link, version, code, revoked, keychain, invalidResponse, http(Int)

    var errorDescription: String? {
        switch self {
        case .address: "请使用 HTTPS、Tailscale 或局域网私有 IPv4 地址。"
        case .transportSecurity: "iOS 安全策略拦截了网关连接（ATS -1022）。请核对地址，或使用已配置的 HTTPS 网关。"
        case .link: "配对链接无效，请在桌面端重新生成。"
        case .version: "网关协议版本不兼容。"
        case .code: "配对码已失效，请在桌面端重新生成。"
        case .revoked: "此设备的授权已失效，请重新配对。"
        case .keychain: "无法访问钥匙串，请解锁设备后重试。"
        case .invalidResponse: "网关返回了无法识别的数据。"
        case .http(409): "任务状态已改变，请刷新后重试。"
        case .http(429): "请求过于频繁，请稍后再试。"
        case .http(let status): "网关请求失败（HTTP \(status)）。"
        }
    }
}

struct Pairing {
    let url: URL
    let code: String
    let requiresLANConfirmation: Bool

    init(address: String, code: String) throws {
        let raw = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var parts = URLComponents(string: raw),
              let host = parts.host, !host.isEmpty,
              let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              (1...65535).contains(parts.port ?? 443) else { throw GatewayError.address }
        if scheme == "http" {
            let octets = host.components(separatedBy: ".").compactMap { UInt8($0) }
            guard octets.count == 4, octets.map(String.init).joined(separator: ".") == host
            else { throw GatewayError.address }
            let tailscale = octets[0] == 100 && (64...127).contains(octets[1])
            let lan = octets[0] == 10 || (octets[0] == 172 && (16...31).contains(octets[1]))
                || (octets[0] == 192 && octets[1] == 168)
            guard lan || tailscale || host == "127.0.0.1" else { throw GatewayError.address }
            requiresLANConfirmation = lan
        } else {
            requiresLANConfirmation = false
        }
        parts.scheme = scheme
        guard let url = parts.url else { throw GatewayError.address }
        self.url = url
        self.code = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !self.code.isEmpty else { throw GatewayError.code }
    }

    init(link: URL) throws {
        guard let parts = URLComponents(url: link, resolvingAgainstBaseURL: false),
              parts.scheme == "braid", parts.host == "pair", parts.path.isEmpty,
              parts.user == nil, parts.password == nil, parts.port == nil, parts.fragment == nil
        else { throw GatewayError.link }
        func value(_ name: String) throws -> String {
            let items = parts.queryItems?.filter { $0.name == name } ?? []
            guard items.count == 1, let value = items.first?.value else { throw GatewayError.link }
            return value
        }
        guard try value("v") == "1" else { throw GatewayError.version }
        try self.init(address: value("url"), code: value("code"))
    }
}

struct Connection: Codable {
    let url: URL
    let hostName, accessToken: String
}

/// Keep the address and token together so reconnects cannot send a token to a different host.
struct Vault {
    var account = "paired-desktop"

    private var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "com.braid.ios.gateway",
         kSecAttrAccount as String: account]
    }

    func read() throws -> Connection? {
        var search = query
        search[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(search as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw GatewayError.keychain }
        return try JSONDecoder().decode(Connection.self, from: data)
    }

    func save(_ connection: Connection) throws {
        var entry = query
        entry[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        entry[kSecValueData as String] = try JSONEncoder().encode(connection)
        guard SecItemAdd(entry as CFDictionary, nil) == errSecSuccess else { throw GatewayError.keychain }
    }

    func clear() throws {
        let result = SecItemDelete(query as CFDictionary)
        guard result == errSecSuccess || result == errSecItemNotFound else { throw GatewayError.keychain }
    }
}
