import SwiftUI

struct LoginView: View {
    @EnvironmentObject private var app: AppState

    @State private var lan = ""
    @State private var wan = ""
    @State private var username = ""
    @State private var password = ""
    @State private var isBusy = false
    @State private var errorText: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                header
                serverSection
                accountSection
                if let errorText {
                    Text(errorText)
                        .font(.footnote)
                        .foregroundColor(.red)
                        .fixedSize(horizontal: false, vertical: true)
                }
                loginButton
                footnote
            }
            .padding(24)
        }
        .background(Color(.systemGroupedBackground))
        .onAppear {
            lan = app.settings.lanURL
            wan = app.settings.wanURL
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("东西放哪了")
                .font(.largeTitle.weight(.bold))
            Text("记下每件东西放在哪，找的时候一句话就够。")
                .font(.subheadline)
                .foregroundColor(.secondary)
        }
        .padding(.top, 30)
    }

    private var serverSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            sectionTitle("服务器")
            field(title: "局域网地址", placeholder: "192.168.6.66:18080", text: $lan)
            field(title: "公网地址（可选）", placeholder: "items.clzs.asia:9443", text: $wan)
            Text("在家自动走局域网，出门走公网；两个都填最稳。")
                .font(.caption2)
                .foregroundColor(.secondary)
        }
    }

    private var accountSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            sectionTitle("账号")
            field(title: "用户名", placeholder: "在 HomeBox 里注册的账号", text: $username)
            secureField(title: "密码", placeholder: "密码", text: $password)
        }
    }

    private var loginButton: some View {
        Button {
            Task { await submit() }
        } label: {
            HStack {
                if isBusy { ProgressView().tint(.white) }
                Text(isBusy ? "正在连接…" : "连接服务器")
                    .font(.headline)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 14)
            .background(Color.accentColor)
            .foregroundColor(.white)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .disabled(isBusy || username.isEmpty || password.isEmpty || (lan.isEmpty && wan.isEmpty))
        .opacity(isBusy ? 0.7 : 1)
    }

    private var footnote: some View {
        Text("账号在 HomeBox 后台注册；家人用邀请链接加入同一个家庭组后，在这里登录即可看到同一批数据。")
            .font(.caption2)
            .foregroundColor(.secondary)
            .padding(.bottom, 30)
    }

    private func sectionTitle(_ text: String) -> some View {
        Text(text)
            .font(.caption.weight(.semibold))
            .foregroundColor(.secondary)
    }

    private func field(title: String, placeholder: String, text: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.caption).foregroundColor(.secondary)
            TextField(placeholder, text: text)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .padding(12)
                .background(Color(.secondarySystemGroupedBackground))
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
    }

    private func secureField(title: String, placeholder: String, text: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.caption).foregroundColor(.secondary)
            SecureField(placeholder, text: text)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .padding(12)
                .background(Color(.secondarySystemGroupedBackground))
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
    }

    private func submit() async {
        isBusy = true
        errorText = nil
        defer { isBusy = false }
        do {
            try await app.login(lan: lan, wan: wan, username: username, password: password)
        } catch {
            errorText = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }
}
