import SwiftUI

struct Thumbnail: View {
    @EnvironmentObject private var app: AppState
    let path: String?
    var size: CGFloat = 46

    var body: some View {
        Group {
            if let url = app.absoluteURL(path) {
                AsyncImage(url: url) { phase in
                    switch phase {
                    case .success(let image):
                        image.resizable().scaledToFill()
                    default:
                        placeholder
                    }
                }
            } else {
                placeholder
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private var placeholder: some View {
        ZStack {
            Color.secondary.opacity(0.12)
            Image(systemName: "shippingbox")
                .font(.system(size: size * 0.4))
                .foregroundColor(.secondary)
        }
    }
}

struct ItemRowView: View {
    let item: ItemSummary

    var body: some View {
        HStack(spacing: 12) {
            Thumbnail(path: item.photoUrl)
            VStack(alignment: .leading, spacing: 3) {
                Text(item.name)
                    .font(.body.weight(.medium))
                    .lineLimit(1)
                if let path = item.locationPath, !path.isEmpty {
                    Text(path)
                        .font(.caption)
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                }
                if let note = item.description, !note.isEmpty {
                    Text(note)
                        .font(.caption2)
                        .foregroundColor(.secondary.opacity(0.8))
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
    }
}

struct EmptyHint: View {
    let title: String
    let systemImage: String

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: systemImage)
                .font(.system(size: 40))
                .foregroundColor(.secondary.opacity(0.6))
            Text(title)
                .font(.footnote)
                .foregroundColor(.secondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 32)
    }
}

/// 把所有位置摊平成「缩进 + 名称」的下拉选项。
struct FlatPlace: Identifiable, Hashable {
    let id: String
    let title: String
    let depth: Int
}

func flattenPlaces(_ nodes: [PlaceNode], depth: Int = 0) -> [FlatPlace] {
    nodes.flatMap { node in
        [FlatPlace(id: node.id, title: node.name, depth: depth)]
            + flattenPlaces(node.children ?? [], depth: depth + 1)
    }
}
