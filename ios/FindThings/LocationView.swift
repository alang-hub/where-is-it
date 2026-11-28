import SwiftUI

struct LocationView: View {
    @EnvironmentObject private var app: AppState
    let node: PlaceNode

    @State private var items: [ItemSummary] = []
    @State private var page = 1
    @State private var hasMore = false
    @State private var isLoading = false
    @State private var showAdd = false
    @State private var errorText: String?

    var body: some View {
        List {
            if let children = node.children, !children.isEmpty {
                Section("子位置") {
                    ForEach(children) { child in
                        NavigationLink {
                            LocationView(node: child)
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "folder")
                                    .foregroundColor(.accentColor)
                                Text(child.name)
                                Spacer()
                                Text("\(child.displayCount)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundColor(.secondary)
                            }
                        }
                    }
                }
            }

            Section("物品（\(node.displayCount)）") {
                if items.isEmpty && !isLoading {
                    EmptyHint(title: errorText ?? "这个位置还没有记录。", systemImage: "shippingbox")
                }
                ForEach(items) { item in
                    NavigationLink {
                        ItemDetailView(itemId: item.id)
                    } label: {
                        ItemRowView(item: item)
                    }
                }
                if hasMore {
                    Button("加载更多") {
                        Task { await load(nextPage: page + 1) }
                    }
                }
            }
        }
        .navigationTitle(node.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                Button {
                    showAdd = true
                } label: {
                    Image(systemName: "plus")
                }
            }
        }
        .refreshable { await load(nextPage: 1) }
        .task { await load(nextPage: 1) }
        .sheet(isPresented: $showAdd) {
            ItemEditorView(existing: nil, defaultLocationId: node.id)
        }
    }

    private func load(nextPage: Int) async {
        guard let api = app.api, !isLoading else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            let response = try await api.items(locationId: node.id, page: nextPage)
            if nextPage == 1 {
                items = response.items
            } else {
                items.append(contentsOf: response.items)
            }
            page = response.page
            hasMore = response.hasMore
            errorText = nil
        } catch {
            errorText = (error as? LocalizedError)?.errorDescription ?? "加载失败"
        }
    }
}
