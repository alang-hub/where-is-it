import PhotosUI
import SwiftUI
import UIKit

struct ItemEditorView: View {
    @EnvironmentObject private var app: AppState
    @Environment(\.dismiss) private var dismiss

    let existing: ItemSummary?
    let defaultLocationId: String?

    @State private var name = ""
    @State private var note = ""
    @State private var locationId: String?
    @State private var picked: [PhotosPickerItem] = []
    @State private var images: [UIImage] = []
    @State private var saving = false
    @State private var errorText: String?
    @State private var showCamera = false
    @State private var prepared = false

    private var flatPlaces: [FlatPlace] { flattenPlaces(app.tree) }

    var body: some View {
        NavigationStack {
            Form {
                Section("名称") {
                    TextField("比如：白色 65W 充电头", text: $name)
                }

                Section("位置") {
                    if flatPlaces.isEmpty {
                        Text("还没有位置，先去 HomeBox 网页版建好位置树。")
                            .font(.footnote)
                            .foregroundColor(.secondary)
                    } else {
                        Picker("放在哪", selection: $locationId) {
                            Text("未指定").tag(Optional<String>.none)
                            ForEach(flatPlaces) { place in
                                Text(String(repeating: "　", count: place.depth) + place.title)
                                    .tag(Optional(place.id))
                            }
                        }
                        .pickerStyle(.menu)
                    }
                }

                Section("详细说明（选填）") {
                    TextField("什么颜色、什么型号、在这一格哪一边", text: $note, axis: .vertical)
                        .lineLimit(3...6)
                }

                Section("照片（选填）") {
                    if !images.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(images.indices, id: \.self) { index in
                                    ZStack(alignment: .topTrailing) {
                                        Image(uiImage: images[index])
                                            .resizable()
                                            .scaledToFill()
                                            .frame(width: 76, height: 76)
                                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                        Button {
                                            images.remove(at: index)
                                        } label: {
                                            Image(systemName: "xmark.circle.fill")
                                                .foregroundColor(.white)
                                                .background(Circle().fill(Color.black.opacity(0.5)))
                                        }
                                        .offset(x: 6, y: -6)
                                    }
                                }
                            }
                            .padding(.vertical, 4)
                        }
                    }
                    HStack {
                        Button {
                            showCamera = true
                        } label: {
                            Label("拍照", systemImage: "camera")
                        }
                        PhotosPicker(selection: $picked, maxSelectionCount: 4, matching: .images) {
                            Label("从相册选", systemImage: "photo.on.rectangle")
                        }
                    }
                    .font(.footnote)
                }

                if let errorText {
                    Section {
                        Text(errorText)
                            .font(.footnote)
                            .foregroundColor(.red)
                    }
                }
            }
            .navigationTitle(existing == nil ? "记一件东西" : "编辑")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "保存中…" : "保存") {
                        Task { await save() }
                    }
                    .disabled(saving || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .onAppear(perform: prepare)
            .onChange(of: picked) { _ in
                Task { await loadPicked() }
            }
            .sheet(isPresented: $showCamera) {
                CameraPicker { image in images.append(image) }
            }
        }
    }

    private func prepare() {
        guard !prepared else { return }
        prepared = true
        if let existing {
            name = existing.name
            note = existing.description ?? ""
            locationId = existing.locationId ?? defaultLocationId
        } else {
            locationId = defaultLocationId
        }
    }

    private func loadPicked() async {
        guard !picked.isEmpty else { return }
        var loaded: [UIImage] = []
        for item in picked {
            if let data = try? await item.loadTransferable(type: Data.self),
               let image = UIImage(data: data) {
                loaded.append(image)
            }
        }
        if !loaded.isEmpty {
            images.append(contentsOf: loaded)
        }
        picked = []
    }

    private func save() async {
        guard let api = app.api else { return }
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else { return }
        saving = true
        defer { saving = false }

        do {
            let target: ItemSummary
            if let existing {
                target = try await api.patchItem(
                    id: existing.id,
                    name: trimmedName,
                    description: note,
                    locationId: locationId
                )
            } else {
                target = try await api.createItem(
                    name: trimmedName,
                    description: note.isEmpty ? nil : note,
                    locationId: locationId
                )
            }

            if !images.isEmpty {
                let payloads = images.compactMap { ImageTools.payload($0) }
                if !payloads.isEmpty {
                    _ = try await api.uploadPhotos(itemId: target.id, photos: payloads)
                }
            }

            await app.refreshAll()
            dismiss()
        } catch {
            errorText = (error as? LocalizedError)?.errorDescription ?? "保存失败"
        }
    }
}

enum ImageTools {
    /// 长边压到 1600px、JPEG 0.8，一张大约 300~600KB。
    static func payload(_ image: UIImage, maxEdge: CGFloat = 1600,
                        quality: CGFloat = 0.8) -> PhotoPayload? {
        let original = image.size
        guard original.width > 0, original.height > 0 else { return nil }
        let scale = min(1, maxEdge / max(original.width, original.height))
        let target = CGSize(width: original.width * scale, height: original.height * scale)
        let renderer = UIGraphicsImageRenderer(size: target)
        let scaled = renderer.image { _ in
            image.draw(in: CGRect(origin: .zero, size: target))
        }
        guard let data = scaled.jpegData(compressionQuality: quality) else { return nil }
        return PhotoPayload(
            data: data,
            filename: "photo-\(UUID().uuidString.prefix(8)).jpg",
            mime: "image/jpeg"
        )
    }
}
