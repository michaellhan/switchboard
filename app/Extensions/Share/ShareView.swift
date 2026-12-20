import SwiftUI

/// The share sheet: what was shared as a prompt you can add to, its files, and Send. The project is left on
/// Auto, so switchboard picks where the task runs.
struct ShareView: View {
    @ObservedObject var model: ShareModel
    /// Closes the sheet: true once the task was sent.
    let close: (Bool) -> Void
    @FocusState private var typing: Bool

    var body: some View {
        VStack(spacing: 0) {
            header
            Rectangle().fill(Palette.rule).frame(height: 1)
            Group {
                if !model.paired {
                    notice(SBError.notPaired.message, color: Palette.warn)
                } else if model.phase == .loading {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Reading what you shared…").font(.callout).foregroundStyle(Palette.muted)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    composer
                }
            }
            .padding(16)
            Spacer(minLength: 0)
        }
        .background(Palette.bg)
        .tint(Palette.text)
        .onAppear { if model.phase == .ready { typing = true } }
        .onChange(of: model.phase) {
            if model.phase == .ready, model.problem == nil { typing = true }
            // Leave "Sent" up for a moment, then close.
            if model.phase == .sent {
                Task {
                    try? await Task.sleep(for: .milliseconds(700))
                    close(true)
                }
            }
        }
    }

    private var header: some View {
        HStack(spacing: 10) {
            Button("Cancel") { close(false) }
                .buttonStyle(PlainFace(filled: false))
                .disabled(model.phase == .sent)
                .keyboardShortcut(.cancelAction)
            Spacer(minLength: 0)
            HStack(spacing: 7) {
                Logo(size: 16)
                Text("New task").font(.callout.weight(.semibold)).foregroundStyle(Palette.text)
            }
            Spacer(minLength: 0)
            Button(model.phase == .sent ? "Sent" : "Send") { Task { await model.send() } }
                .buttonStyle(PlainFace(filled: true))
                .disabled(!model.canSend)
                .keyboardShortcut(.defaultAction)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 10) {
                TextField("What should be done with this?", text: $model.text, axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(.body)
                    .foregroundStyle(Palette.text)
                    .lineLimit(3...8)
                    .focused($typing)
                    .newlineKeys()
                    .disabled(model.busy || model.phase == .sent)
                if !model.files.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(model.files) { FileTile(file: $0, locked: model.busy || model.phase == .sent) { id in model.remove(id) } }
                        }
                    }
                }
            }
            .padding(12)
            .background(Palette.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(typing ? Palette.faint : Palette.rule, lineWidth: 1))

            HStack(spacing: 6) {
                Image(systemName: "folder").font(.caption)
                Text("Project: Auto").font(.callout)
                Text("switchboard picks where it runs").font(.caption).foregroundStyle(Palette.faint).lineLimit(1)
            }
            .foregroundStyle(Palette.muted)
            .accessibilityElement(children: .combine)

            if case .sending(let what) = model.phase {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(what).font(.callout).foregroundStyle(Palette.muted)
                }
            } else if model.phase == .sent {
                notice("Sent. Switchboard has the task.", color: Palette.ok)
            }
            if let problem = model.problem {
                notice(problem, color: Palette.bad)
            }
            if let note = model.note {
                Text(note).font(.caption).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func notice(_ text: String, color: Color) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Dot(color: color).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1 }
            Text(text).font(.callout).foregroundStyle(Palette.text).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A shared file: a picture as its thumbnail, anything else as its name and size.
private struct FileTile: View {
    let file: SharedFile
    let locked: Bool
    let remove: (UUID) -> Void
    private static let side: CGFloat = 64

    var body: some View {
        Group {
            if let thumb = file.thumb {
                Image(decorative: thumb, scale: 1).resizable().scaledToFill()
                    .frame(width: Self.side, height: Self.side)
            } else {
                VStack(alignment: .leading, spacing: 3) {
                    Image(systemName: "doc").font(.callout).foregroundStyle(Palette.muted)
                    Spacer(minLength: 0)
                    Text(file.name).font(.caption2.weight(.medium)).foregroundStyle(Palette.text).lineLimit(2).truncationMode(.middle)
                    Text(file.sizeText).font(.caption2).foregroundStyle(Palette.muted).lineLimit(1)
                }
                .padding(7)
                .frame(width: 112, height: Self.side, alignment: .leading)
                .background(Palette.inset)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Palette.rule))
        .overlay(alignment: .topTrailing) {
            if !locked {
                Button { remove(file.id) } label: {
                    Image(systemName: "xmark").font(.system(size: 8, weight: .bold)).foregroundStyle(Palette.bg)
                        .frame(width: 18, height: 18)
                        .background(Palette.text.opacity(0.85), in: Circle())
                        .padding(4)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Remove \(file.name)")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(file.isImage ? "Picture \(file.name)" : "\(file.name), \(file.sizeText)")
    }
}

/// The sheet's two buttons: the filled ink one that sends, and a quiet one.
private struct PlainFace: ButtonStyle {
    let filled: Bool

    func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration, filled: filled) }

    private struct Face: View {
        @Environment(\.isEnabled) private var enabled
        let configuration: Configuration
        let filled: Bool

        #if os(iOS)
        private static let pad: CGFloat = 9
        #else
        private static let pad: CGFloat = 6
        #endif

        var body: some View {
            if filled {
                configuration.label
                    .font(.callout.weight(.semibold))
                    .foregroundStyle(Palette.bg)
                    .padding(.horizontal, 16)
                    .padding(.vertical, Self.pad)
                    .background(Palette.text.opacity(enabled ? (configuration.isPressed ? 0.75 : 1) : 0.25), in: Capsule())
                    .contentShape(Capsule())
            } else {
                configuration.label
                    .font(.callout.weight(.medium))
                    .foregroundStyle(enabled ? Palette.text : Palette.faint)
                    .padding(.horizontal, 10)
                    .padding(.vertical, Self.pad)
                    .background(Palette.text.opacity(configuration.isPressed ? 0.07 : 0), in: Capsule())
                    .contentShape(Capsule())
            }
        }
    }
}
