import SwiftUI

struct ItemDetailView: View {
    @EnvironmentObject private var app: AppState
    let itemId: String
    var preloaded: ItemSummary?

    @State private var item: ItemSummary?
    @State private var isLoading = false
    @State private var showEdit = false
    @State private var showReminder = false

    var body: some View {
        Group {
            if let item {
                content(item)
            } else if isLoading {
                ProgressView("加载中…")
            } else {
                EmptyHint(title: "没能打开这条记录，下拉重试。", systemImage: "exclamationmark.triangle")
            }
        }
        .navigationTitle(item?.name ?? "物品")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                Menu {
                    Button { showEdit = true } label: { Label("编辑", systemImage: "pencil") }
                    Button { showReminder = true } label: { Label("加到期提醒", systemImage: "calendar.badge.clock") }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
            }
        }
        .task { await load() }
        .refreshable { await load() }
        .sheet(isPresented: $showEdit) {
            if let item {
                ItemEditorView(existing: item, defaultLocationId: item.locationId)
            }
        }
        .sheet(isPresented: $showReminder) {
            if let item {
                ReminderEditorView(item: item)
            }
        }
    }

    private func content(_ item: ItemSummary) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                photos(item)
                VStack(alignment: .leading, spacing: 8) {
                    Text(item.name).font(.title2.weight(.bold))
                    if let path = item.locationPath, !path.isEmpty {
                        HStack(spacing: 6) {
                            Image(systemName: "mappin.and.ellipse")
                                .foregroundColor(.accentColor)
                            Text(path)
                                .font(.subheadline)
                                .foregroundColor(.secondary)
                        }
                    }
                    if let note = item.description, !note.isEmpty {
                        Text(note)
                            .font(.body)
                            .padding(.top, 4)
                    }
                    if let tags = item.tags, !tags.isEmpty {
                        HStack {
                            ForEach(tags, id: \.self) { tag in
                                Text(tag)
                                    .font(.caption)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(Color.accentColor.opacity(0.12))
                                    .foregroundColor(.accentColor)
                                    .clipShape(Capsule())
                            }
                        }
                        .padding(.top, 4)
                    }
                }

                if let reminders = app.reminders?.items.filter({ $0.itemId == item.id }), !reminders.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("到期提醒").font(.caption.weight(.semibold)).foregroundColor(.secondary)
                        ForEach(reminders) { reminder in
                            HStack {
                                Text("\(reminder.kindLabel ?? "其他") · \(reminder.dueDate)")
                                Spacer()
                                Text(reminder.stateLabel)
                                    .foregroundColor(reminder.isOverdue ? .red : .orange)
                            }
                            .font(.footnote)
                        }
                    }
                }

                if let updated = item.updatedAt {
                    Text("最后更新：\(updated.prefix(10))")
                        .font(.caption2)
                        .foregroundColor(.secondary)
                }
                Spacer(minLength: 20)
            }
            .padding(20)
        }
    }

    @ViewBuilder
    private func photos(_ item: ItemSummary) -> some View {
        if item.allPhotos.isEmpty {
            ZStack {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(Color.secondary.opacity(0.1))
                    .frame(height: 180)
                VStack(spacing: 6) {
                    Image(systemName: "photo")
                        .font(.system(size: 32))
                        .foregroundColor(.secondary)
                    Text("还没有照片")
                        .font(.caption)
                        .foregroundColor(.secondary)
                }
            }
        } else {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(item.allPhotos, id: \.self) { path in
                        if let url = app.absoluteURL(path) {
                            AsyncImage(url: url) { phase in
                                switch phase {
                                case .success(let image):
                                    image.resizable().scaledToFill()
                                default:
                                    Color.secondary.opacity(0.1)
                                        .overlay(ProgressView())
                                }
                            }
                            .frame(width: 240, height: 240)
                            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                        }
                    }
                }
            }
        }
    }

    private func load() async {
        if let preloaded { item = preloaded }
        guard let api = app.api else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            item = try await api.item(id: itemId)
        } catch {
            // 网络失败时保留已有数据
        }
    }
}
