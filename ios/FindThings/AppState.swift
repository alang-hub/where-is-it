import Foundation
import SwiftUI

struct ConnectionSettings: Codable {
    var lanURL: String = ""
    var wanURL: String = ""
}

@MainActor
final class AppState: ObservableObject {
    @Published var token: String?
    @Published var user: UserInfo?
    @Published var baseURL: URL?
    @Published var tree: [PlaceNode] = []
    @Published var recent: [ItemSummary] = []
    @Published var reminders: RemindersResponse?
    @Published var alertMessage: String?
    @Published var isBusy = false
    @Published var usingLAN = false

    private let settingsKey = "connection.settings"
    private let tokenKey = "session.token"

    var settings: ConnectionSettings {
        didSet { persistSettings() }
    }

    var reminderBadge: Int { reminders?.badgeCount ?? 0 }

    var displayServer: String { baseURL?.absoluteString ?? "未连接" }

    init() {
        if let data = UserDefaults.standard.data(forKey: "connection.settings"),
           let decoded = try? JSONDecoder().decode(ConnectionSettings.self, from: data) {
            settings = decoded
        } else {
            settings = ConnectionSettings()
        }
        token = Keychain.read(tokenKey)
    }

    // MARK: - 会话

    var api: APIClient? {
        guard let baseURL else { return nil }
        return APIClient(baseURL: baseURL, token: token)
    }

    func absoluteURL(_ path: String?) -> URL? {
        guard let path, !path.isEmpty else { return nil }
        if path.hasPrefix("http") { return URL(string: path) }
        guard let baseURL else { return nil }
        return URL(string: path, relativeTo: baseURL)
    }

    private func persistSettings() {
        if let data = try? JSONEncoder().encode(settings) {
            UserDefaults.standard.set(data, forKey: settingsKey)
        }
    }

    private func saveToken(_ value: String?) {
        token = value
        if let value {
            Keychain.save(value, for: tokenKey)
        } else {
            Keychain.delete(tokenKey)
        }
    }

    func show(_ message: String) { alertMessage = message }

    // MARK: - 启动

    func bootstrap() async {
        guard baseURL == nil else { return }
        await resolveBase(probe: true)
        guard token != nil else { return }
        do {
            user = try await api?.me()
            await refreshAll()
        } catch let error as APIError where error.statusCode == 401 {
            // 只有服务端明确拒绝才清会话；网络错误保留离线状态
            saveToken(nil)
            user = nil
        } catch {
            // 网络问题就先用缓存，不打断使用
        }
    }

    /// 先探局域网，1.5 秒不通再走公网。
    func resolveBase(probe: Bool) async {
        let lan = APIClient.normalize(settings.lanURL)
        let wan = APIClient.normalize(settings.wanURL)

        if probe, let lan, await APIClient.probe(lan) {
            baseURL = lan
            usingLAN = true
            return
        }
        if let wan {
            baseURL = wan
            usingLAN = false
            return
        }
        if let lan {
            baseURL = lan
            usingLAN = true
            return
        }
        baseURL = nil
    }

    func login(lan: String, wan: String, username: String, password: String) async throws {
        settings.lanURL = lan.trimmingCharacters(in: .whitespacesAndNewlines)
        settings.wanURL = wan.trimmingCharacters(in: .whitespacesAndNewlines)
        await resolveBase(probe: true)

        guard let api else { throw APIError(statusCode: 0, message: "请填写服务器地址") }
        let response = try await api.login(username: username, password: password)
        saveToken(response.token)
        user = response.user
        await refreshAll()
    }

    func logout() async {
        _ = try? await api?.logout()
        saveToken(nil)
        user = nil
        tree = []
        recent = []
        reminders = nil
    }

    // MARK: - 数据

    func refreshAll() async {
        async let treeTask: Void = refreshTree()
        async let recentTask: Void = refreshRecent()
        async let reminderTask: Void = refreshReminders()
        _ = await (treeTask, recentTask, reminderTask)
    }

    func refreshTree() async {
        guard let api else { return }
        do {
            tree = try await api.tree().children
        } catch let error as APIError where error.statusCode == 401 {
            await forceLogout()
        } catch {
            // 静默：首页仍可用缓存展示
        }
    }

    func refreshRecent() async {
        guard let api else { return }
        do {
            recent = try await api.items(locationId: nil, page: 1, pageSize: 10).items
        } catch let error as APIError where error.statusCode == 401 {
            await forceLogout()
        } catch {
        }
    }

    func refreshReminders() async {
        guard let api else { return }
        do {
            reminders = try await api.reminders()
        } catch let error as APIError where error.statusCode == 401 {
            await forceLogout()
        } catch {
        }
    }

    private func forceLogout() async {
        saveToken(nil)
        user = nil
        show("登录已失效，请重新登录")
    }
}
