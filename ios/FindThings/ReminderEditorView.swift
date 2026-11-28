import SwiftUI

struct ReminderEditorView: View {
    @EnvironmentObject private var app: AppState
    @Environment(\.dismiss) private var dismiss

    let item: ItemSummary

    @State private var kind = "warranty"
    @State private var dueDate = Date().addingTimeInterval(60 * 60 * 24 * 30)
    @State private var advanceDays = 30
    @State private var note = ""
    @State private var saving = false
    @State private var errorText: String?

    private let kinds: [(value: String, label: String)] = [
        ("warranty", "保修到期"),
        ("expiry", "有效期"),
        ("other", "其他"),
    ]

    var body: some View {
        NavigationStack {
            Form {
                Section("物品") {
                    Text(item.name)
                    if let path = item.locationPath, !path.isEmpty {
                        Text(path).font(.caption).foregroundColor(.secondary)
                    }
                }

                Section("提醒类型") {
                    Picker("类型", selection: $kind) {
                        ForEach(kinds, id: \.value) { option in
                            Text(option.label).tag(option.value)
                        }
                    }
                    .pickerStyle(.segmented)
                }

                Section("到期日") {
                    DatePicker("日期", selection: $dueDate, displayedComponents: .date)
                    Stepper("提前 \(advanceDays) 天提醒", value: $advanceDays, in: 0...365, step: 7)
                }

                Section("备注（选填）") {
                    TextField("比如：发票在书房文件袋", text: $note, axis: .vertical)
                        .lineLimit(2...4)
                }

                if let errorText {
                    Section {
                        Text(errorText).font(.footnote).foregroundColor(.red)
                    }
                }
            }
            .navigationTitle("加到期提醒")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "保存中…" : "保存") {
                        Task { await save() }
                    }
                    .disabled(saving)
                }
            }
        }
    }

    private func save() async {
        guard let api = app.api else { return }
        saving = true
        defer { saving = false }
        do {
            _ = try await api.createReminder(
                itemId: item.id,
                itemName: item.name,
                kind: kind,
                dueDate: Self.formatter.string(from: dueDate),
                advanceDays: advanceDays,
                note: note.isEmpty ? nil : note
            )
            await app.refreshReminders()
            dismiss()
        } catch {
            errorText = (error as? LocalizedError)?.errorDescription ?? "保存失败"
        }
    }

    private static let formatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter
    }()
}
