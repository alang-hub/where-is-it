import SwiftUI

struct SettingsView: View {
    @EnvironmentObject private var app: AppState

    @State private var lan = ""
    @State private var wan = ""
    @State private var savedNotice: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("服务器") {
                    TextField("局域网地址", text: $lan)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                    TextField("公网地址（可选）", text: $wan)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                    Button("保存并重新探测") {
                        Task { await saveAndProbe() }
                    }
                    LabeledContent("当前入口", value: app.displayServer)
                    LabeledContent("网络", value: app.usingLAN ? "局域网" : "公网 / 备用")
                }

                Section("账号") {
                    LabeledContent("用户名", value: app.user?.name ?? "—")
                    LabeledContent("家庭组", value: (app.user?.groupName?.isEmpty == false ? app.user?.groupName : "—") ?? "—")
                    Button("退出登录", role: .destructive) {
                        Task { await app.logout() }
                    }
                }

                Section("关于") {
                    LabeledContent("版本", value: "1.0")
                    Text("数据存在自家 NAS 上，不经过第三方服务。照片会压缩后上传，原图留在相册里。")
                        .font(.footnote)
                        .foregroundColor(.secondary)
                }

                if let savedNotice {
                    Section {
                        Text(savedNotice).font(.footnote).foregroundColor(.secondary)
                    }
                }
            }
            .navigationTitle("我的")
            .onAppear {
                lan = app.settings.lanURL
                wan = app.settings.wanURL
            }
        }
    }

    private func saveAndProbe() async {
        app.settings = ConnectionSettings(
            lanURL: lan.trimmingCharacters(in: .whitespacesAndNewlines),
            wanURL: wan.trimmingCharacters(in: .whitespacesAndNewlines)
        )
        await app.resolveBase(probe: true)
        await app.refreshAll()
        savedNotice = "已切换到 \(app.displayServer)"
    }
}
