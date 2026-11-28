import SwiftUI

struct HomeView: View {
    @EnvironmentObject private var app: AppState

    @State private var showAdd = false
    @State private var showScanner = false
    @State private var scannedItem: ItemSummary?
    @State private var loadError: String?

    var body: some View {
        NavigationStack {
            List {
                if app.reminderBadge > 0 {
                    Section {
                        NavigationLink {
                            RemindersView()
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "bell.badge.fill")
                                    .foregroundColor(.orange)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("有 \(app.reminderBadge) 件东西快到期了")
                                        .font(.body.weight(.medium))
                                    Text("证件、药品、保修——点进去看明细")
                                        .font(.caption)
                                        .foregroundColor(.secondary)
                                }
                            }
                        }
                    }
                }

                Section("位置") {
                    if app.tree.isEmpty {
                        EmptyHint(
                            title: loadError ?? "还没有位置。先去 HomeBox 网页版建一个「家」，再往下分房间和柜子。",
                            systemImage: "square.grid.2x2"
                        )
                    } else {
                        ForEach(app.tree) { node in
                            NavigationLink {
                                LocationView(node: node)
                            } label: {
                                PlaceRowView(node: node)
                            }
                        }
                    }
                }

                Section("最近记录") {
                    if app.recent.isEmpty {
                        Text("还没有记录，点右上角 + 记第一件东西。")
                            .font(.footnote)
                            .foregroundColor(.secondary)
                    } else {
                        ForEach(app.recent) { item in
                            NavigationLink {
                                ItemDetailView(itemId: item.id)
                            } label: {
                                ItemRowView(item: item)
                            }
                        }
                    }
                }
            }
            .navigationTitle("东西放哪了")
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button {
                        showScanner = true
                    } label: {
                        Image(systemName: "qrcode.viewfinder")
                    }
                }
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button {
                        showAdd = true
                    } label: {
                        Image(systemName: "plus")
                    }
                }
            }
            .refreshable { await app.refreshAll() }
            .task {
                if app.tree.isEmpty { await app.refreshAll() }
            }
            .sheet(isPresented: $showAdd) {
                ItemEditorView(existing: nil, defaultLocationId: nil)
            }
            .sheet(isPresented: $showScanner) {
                ScannerSheet { code in
                    showScanner = false
                    Task { await resolveScan(code) }
                }
            }
            .sheet(item: $scannedItem) { item in
                NavigationStack {
                    ItemDetailView(itemId: item.id, preloaded: item)
                }
            }
        }
    }

    private func resolveScan(_ code: String) async {
        var identifier = code.trimmingCharacters(in: .whitespacesAndNewlines)
        if let url = URL(string: identifier) {
            if let last = url.pathComponents.last(where: { $0 != "/" }) {
                identifier = last
            }
        }
        if identifier.hasPrefix("whereisit://") || identifier.hasPrefix("findthings://") {
            identifier = URL(string: identifier)?.lastPathComponent ?? identifier
        }
        guard let api = app.api else { return }
        do {
            let item = try await api.item(id: identifier)
            scannedItem = item
        } catch {
            app.show("没找到编号 \(identifier) 对应的物品。二维码可能过期，或者这张贴纸属于另一个家庭组。")
        }
    }
}

struct PlaceRowView: View {
    let node: PlaceNode

    var body: some View {
        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.accentColor.opacity(0.12))
                    .frame(width: 38, height: 38)
                Image(systemName: "cabinet")
                    .foregroundColor(.accentColor)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(node.name).font(.body.weight(.medium))
                if let path = node.locationPath, path != node.name {
                    Text(path)
                        .font(.caption2)
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                }
            }
            Spacer()
            Text("\(node.displayCount)")
                .font(.caption.monospacedDigit())
                .foregroundColor(.secondary)
        }
        .padding(.vertical, 2)
    }
}
