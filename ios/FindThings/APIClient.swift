import Foundation

struct APIError: LocalizedError {
    let statusCode: Int
    let message: String
    var errorDescription: String? { message }
}

struct PhotoPayload {
    let data: Data
    let filename: String
    let mime: String
}

struct MeResponse: Codable { var user: UserInfo }
struct ReminderActionResponse: Codable {
    var ok: Bool
    var reminder: ReminderItem?
}

struct APIClient {
    let baseURL: URL
    var token: String?

    // MARK: - 地址处理

    /// 允许只填 IP 或域名；私有网段与 Tailscale 段自动补 http，其余补 https。
    static func normalize(_ raw: String) -> URL? {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if !text.contains("://") {
            if text.hasPrefix("[") {
                text = "http://" + text
            } else {
                let host = String(text.split(separator: ":").first ?? Substring(text))
                let isLocal = host.hasPrefix("192.168.")
                    || host.hasPrefix("10.")
                    || host.hasPrefix("172.")
                    || host.hasPrefix("100.")
                    || host == "localhost"
                text = (isLocal ? "http://" : "https://") + text
            }
        }
        while text.hasSuffix("/") { text.removeLast() }
        guard let url = URL(string: text), url.host != nil else { return nil }
        return url
    }

    static func probe(_ base: URL, timeout: TimeInterval = 1.5) async -> Bool {
        var request = URLRequest(url: base.appendingPathComponent("healthz"))
        request.timeoutInterval = timeout
        do {
            let (_, response) = try await URLSession.shared.data(for: request)
            return (response as? HTTPURLResponse)?.statusCode == 200
        } catch {
            return false
        }
    }

    // MARK: - 请求底座

    private var decoder: JSONDecoder {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }

    private func makeURL(_ path: String, query: [URLQueryItem]) throws -> URL {
        let trimmed = path.hasPrefix("/") ? String(path.dropFirst()) : path
        guard var components = URLComponents(
            url: baseURL.appendingPathComponent(trimmed),
            resolvingAgainstBaseURL: false
        ) else {
            throw APIError(statusCode: 0, message: "服务器地址不合法")
        }
        if !query.isEmpty { components.queryItems = query }
        guard let url = components.url else {
            throw APIError(statusCode: 0, message: "请求地址拼接失败")
        }
        return url
    }

    private func makeRequest(
        _ path: String,
        method: String = "GET",
        query: [URLQueryItem] = [],
        body: [String: Any]? = nil,
        timeout: TimeInterval = 20
    ) throws -> URLRequest {
        var request = URLRequest(url: try makeURL(path, query: query))
        request.httpMethod = method
        request.timeoutInterval = timeout
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        return request
    }

    private func perform<T: Decodable>(_ request: URLRequest, as type: T.Type) async throws -> T {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: request)
        } catch {
            throw APIError(statusCode: 0, message: "连不上服务器：\(error.localizedDescription)")
        }
        guard let http = response as? HTTPURLResponse else {
            throw APIError(statusCode: 0, message: "服务器没有返回有效响应")
        }
        if http.statusCode >= 400 {
            throw APIError(
                statusCode: http.statusCode,
                message: Self.errorMessage(from: data) ?? "请求失败（\(http.statusCode)）"
            )
        }
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw APIError(statusCode: http.statusCode, message: "响应解析失败：\(error.localizedDescription)")
        }
    }

    private static func errorMessage(from data: Data) -> String? {
        if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let detail = object["detail"] as? String { return detail }
            if let list = object["detail"] as? [[String: Any]] {
                return list.first?["msg"] as? String
            }
            if let message = object["message"] as? String { return message }
        }
        return String(data: data, encoding: .utf8)
    }

    // MARK: - 接口

    func login(username: String, password: String) async throws -> LoginResponse {
        let request = try makeRequest(
            "api/login", method: "POST",
            body: ["username": username, "password": password]
        )
        return try await perform(request, as: LoginResponse.self)
    }

    func me() async throws -> UserInfo {
        let request = try makeRequest("api/me")
        return try await perform(request, as: MeResponse.self).user
    }

    func logout() async throws {
        let request = try makeRequest("api/logout", method: "POST")
        _ = try await perform(request, as: SimpleOK.self)
    }

    func tree() async throws -> TreeResponse {
        let request = try makeRequest("api/tree")
        return try await perform(request, as: TreeResponse.self)
    }

    func items(locationId: String?, page: Int = 1, pageSize: Int = 30) async throws -> ItemListResponse {
        var query: [URLQueryItem] = [
            URLQueryItem(name: "page", value: String(page)),
            URLQueryItem(name: "page_size", value: String(pageSize)),
        ]
        if let locationId { query.append(URLQueryItem(name: "location_id", value: locationId)) }
        let request = try makeRequest("api/items", query: query)
        return try await perform(request, as: ItemListResponse.self)
    }

    func item(id: String) async throws -> ItemSummary {
        let request = try makeRequest("api/items/\(id)")
        return try await perform(request, as: ItemSummary.self)
    }

    func search(_ query: String, limit: Int = 30) async throws -> SearchResponse {
        let request = try makeRequest(
            "api/search",
            query: [URLQueryItem(name: "q", value: query), URLQueryItem(name: "limit", value: String(limit))]
        )
        return try await perform(request, as: SearchResponse.self)
    }

    func createItem(name: String, description: String?, locationId: String?) async throws -> ItemSummary {
        var body: [String: Any] = ["name": name]
        if let description, !description.isEmpty { body["description"] = description }
        if let locationId { body["location_id"] = locationId }
        let request = try makeRequest("api/items", method: "POST", body: body)
        return try await perform(request, as: ItemSummary.self)
    }

    func patchItem(id: String, name: String?, description: String?, locationId: String?) async throws -> ItemSummary {
        var body: [String: Any] = [:]
        if let name, !name.isEmpty { body["name"] = name }
        if let description { body["description"] = description }
        if let locationId { body["location_id"] = locationId }
        let request = try makeRequest("api/items/\(id)", method: "PATCH", body: body)
        return try await perform(request, as: ItemSummary.self)
    }

    func uploadPhotos(itemId: String, photos: [PhotoPayload]) async throws -> PhotoUploadResponse {
        let boundary = "Boundary-\(UUID().uuidString)"
        var request = try makeRequest("api/items/\(itemId)/photos", method: "POST", timeout: 60)
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")

        var body = Data()
        for photo in photos {
            body.append("--\(boundary)\r\n")
            body.append("Content-Disposition: form-data; name=\"files\"; filename=\"\(photo.filename)\"\r\n")
            body.append("Content-Type: \(photo.mime)\r\n\r\n")
            body.append(contentsOf: photo.data)
            body.append("\r\n")
        }
        body.append("--\(boundary)--\r\n")
        request.httpBody = body

        return try await perform(request, as: PhotoUploadResponse.self)
    }

    func reminders(within: Int = 30, includeDone: Bool = false) async throws -> RemindersResponse {
        let request = try makeRequest(
            "api/reminders",
            query: [
                URLQueryItem(name: "within", value: String(within)),
                URLQueryItem(name: "include_done", value: includeDone ? "true" : "false"),
            ]
        )
        return try await perform(request, as: RemindersResponse.self)
    }

    func createReminder(itemId: String, itemName: String, kind: String,
                        dueDate: String, advanceDays: Int, note: String?) async throws -> ReminderCreated {
        var body: [String: Any] = [
            "item_id": itemId,
            "item_name": itemName,
            "kind": kind,
            "due_date": dueDate,
            "advance_days": advanceDays,
        ]
        if let note, !note.isEmpty { body["note"] = note }
        let request = try makeRequest("api/reminders", method: "POST", body: body)
        return try await perform(request, as: ReminderCreated.self)
    }

    func reminderAction(id: Int, action: String, days: Int = 7) async throws -> ReminderActionResponse {
        let request = try makeRequest(
            "api/reminders/\(id)/action", method: "POST",
            body: ["action": action, "days": days]
        )
        return try await perform(request, as: ReminderActionResponse.self)
    }
}

private extension Data {
    mutating func append(_ string: String) {
        if let data = string.data(using: .utf8) { append(contentsOf: data) }
    }
}
