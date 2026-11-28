import SwiftUI

struct RootView: View {
    @EnvironmentObject private var app: AppState

    var body: some View {
        Group {
            if app.token == nil {
                LoginView()
            } else {
                MainTabView()
            }
        }
        .task { await app.bootstrap() }
        .alert("提示", isPresented: Binding(
            get: { app.alertMessage != nil },
            set: { if !$0 { app.alertMessage = nil } }
        )) {
            Button("知道了", role: .cancel) { app.alertMessage = nil }
        } message: {
            Text(app.alertMessage ?? "")
        }
    }
}

struct MainTabView: View {
    @EnvironmentObject private var app: AppState

    var body: some View {
        TabView {
            HomeView()
                .tabItem { Label("找东西", systemImage: "magnifyingglass") }

            SearchView()
                .tabItem { Label("搜索", systemImage: "text.magnifyingglass") }

            RemindersView()
                .tabItem { Label("提醒", systemImage: "bell") }
                .badge(app.reminderBadge)

            SettingsView()
                .tabItem { Label("我的", systemImage: "person.crop.circle") }
        }
    }
}
