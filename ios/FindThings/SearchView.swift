import SwiftUI

struct SearchView: View {
    @EnvironmentObject private var app: AppState

    @State private var query = ""
    @State private var results: [ItemSummary] = []
    @State private var isLoading = false
    @State private var searched = false
    @State private var debounce: Task<Void, Never>?

    var body: some View {
        NavigationStack {
            List {
                if isLoading {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("搜索中…").foregroundColor(.secondary)
                    }
                } else if results.isEmpty {
                    EmptyHint(
                        title: searched
                            ? "没找到。换个叫法试试，比如「充电头」和「充电器」。"
                            : "输入物品名、俗称或位置，比如「护照」「主卧」「充电头」。",
                        systemImage: "magnifyingglass"
                    )
                } else {
                    Section("\(results.count) 条结果") {
                        ForEach(results) { item in
                            NavigationLink {
                                ItemDetailView(itemId: item.id)
                            } label: {
                                ItemRowView(item: item)
                            }
                        }
                    }
                }
            }
            .navigationTitle("搜索")
            .searchable(
                text: $query,
                placement: .navigationBarDrawer(displayMode: .always),
                prompt: "比如：护照 在哪"
            )
            .onChange(of: query) { value in
                debounce?.cancel()
                let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else {
                    results = []
                    searched = false
                    return
                }
                debounce = Task {
                    try? await Task.sleep(nanoseconds: 350_000_000)
                    if Task.isCancelled { return }
                    await run(trimmed)
                }
            }
            .refreshable {
                let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { await run(trimmed) }
            }
        }
    }

    private func run(_ text: String) async {
        guard let api = app.api else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            let response = try await api.search(text)
            results = response.items
            searched = true
        } catch {
            results = []
            searched = true
        }
    }
}
