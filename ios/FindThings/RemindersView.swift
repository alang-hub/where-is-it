import SwiftUI

struct RemindersView: View {
    @EnvironmentObject private var app: AppState
    @State private var busyId: Int?

    private var overdue: [ReminderItem] {
        app.reminders?.items.filter { $0.isOverdue } ?? []
    }

    private var soon: [ReminderItem] {
        app.reminders?.items.filter { !$0.isOverdue } ?? []
    }

    var body: some View {
        NavigationStack {
            List {
                if overdue.isEmpty && soon.isEmpty {
                    EmptyHint(
                        title: "没有快到期的提醒。\n在物品详情页点「加到期提醒」，记下证件的有效期或电器的保修截止。",
                        systemImage: "bell.slash"
                    )
                }
                if !overdue.isEmpty {
                    Section("已逾期 \(overdue.count) 件") {
                        ForEach(overdue) { reminder in
                            row(reminder)
                        }
                    }
                }
                if !soon.isEmpty {
                    Section("即将到期 \(soon.count) 件") {
                        ForEach(soon) { reminder in
                            row(reminder)
                        }
                    }
                }
            }
            .navigationTitle("到期提醒")
            .refreshable { await app.refreshReminders() }
            .task { await app.refreshReminders() }
        }
    }

    private func row(_ reminder: ReminderItem) -> some View {
        NavigationLink {
            ItemDetailView(itemId: reminder.itemId)
        } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: reminder.isOverdue ? "exclamationmark.triangle.fill" : "clock.fill")
                    .foregroundColor(reminder.isOverdue ? .red : .orange)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 3) {
                    Text(reminder.itemName).font(.body.weight(.medium))
                    Text("\(reminder.kindLabel ?? "其他") · 到期 \(reminder.dueDate)")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    if let note = reminder.note, !note.isEmpty {
                        Text(note).font(.caption2).foregroundColor(.secondary)
                    }
                }
                Spacer()
                Text(reminder.stateLabel)
                    .font(.caption.monospacedDigit())
                    .foregroundColor(reminder.isOverdue ? .red : .orange)
            }
            .padding(.vertical, 2)
        }
        .swipeActions(edge: .trailing) {
            Button {
                Task { await act(reminder, action: "resolve") }
            } label: {
                Label("已处理", systemImage: "checkmark")
            }
            .tint(.green)

            Button {
                Task { await act(reminder, action: "snooze", days: 7) }
            } label: {
                Label("延后 7 天", systemImage: "clock.arrow.circlepath")
            }
            .tint(.orange)
        }
        .disabled(busyId == reminder.id)
    }

    private func act(_ reminder: ReminderItem, action: String, days: Int = 7) async {
        guard let api = app.api else { return }
        busyId = reminder.id
        defer { busyId = nil }
        do {
            _ = try await api.reminderAction(id: reminder.id, action: action, days: days)
            await app.refreshReminders()
        } catch {
            app.show((error as? LocalizedError)?.errorDescription ?? "操作失败")
        }
    }
}
