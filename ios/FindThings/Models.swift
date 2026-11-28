import Foundation

struct UserInfo: Codable, Equatable {
    var id: String
    var name: String
    var groupName: String?
}

struct LoginResponse: Codable {
    var token: String
    var user: UserInfo
    var expiresAt: String?
}

struct PlaceNode: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    var parentId: String?
    var locationPath: String?
    var itemCount: Int?
    var subtreeItemCount: Int?
    var children: [PlaceNode]?

    var displayCount: Int { subtreeItemCount ?? itemCount ?? 0 }
}

struct TreeResponse: Codable {
    var children: [PlaceNode]
    var totalLocations: Int?
    var totalItems: Int?
}

struct ItemSummary: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    var description: String?
    var locationId: String?
    var locationPath: String?
    var tags: [String]?
    var photoUrl: String?
    var photoUrls: [String]?
    var updatedAt: String?

    var allPhotos: [String] { photoUrls ?? (photoUrl.map { [$0] } ?? []) }
}

struct ItemListResponse: Codable {
    var items: [ItemSummary]
    var total: Int
    var page: Int
    var pageSize: Int
    var hasMore: Bool
}

struct SearchResponse: Codable {
    var query: String
    var items: [ItemSummary]
    var count: Int
}

struct ReminderItem: Codable, Identifiable, Hashable {
    var id: Int
    var itemId: String
    var itemName: String
    var kind: String
    var kindLabel: String?
    var dueDate: String
    var advanceDays: Int
    var status: String
    var state: String
    var daysLeft: Int
    var note: String?

    var isOverdue: Bool { state == "overdue" }
    var stateLabel: String {
        if daysLeft < 0 { return "已逾期 \(abs(daysLeft)) 天" }
        if daysLeft == 0 { return "今天到期" }
        return "还有 \(daysLeft) 天"
    }
}

struct RemindersResponse: Codable {
    var today: String
    var within: Int
    var items: [ReminderItem]
    var overdue: Int
    var dueSoon: Int

    var badgeCount: Int { overdue + dueSoon }
}

struct ReminderCreated: Codable { var id: Int }

struct PhotoUploadResponse: Codable {
    var uploaded: Int
    var item: ItemSummary
}

struct SimpleOK: Codable { var ok: Bool }
