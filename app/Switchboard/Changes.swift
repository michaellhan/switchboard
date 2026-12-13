import SwiftUI

// What a task changed: its files, and the diff as git writes it, drawn a file at a time.

/// One file's part of a unified diff.
struct DiffFile: Identifiable, Equatable {
    struct Line: Identifiable, Equatable {
        enum Kind { case add, del, same, hunk, note }
        let id: Int
        let kind: Kind
        let text: String
    }

    let path: String
    var status: String
    var adds: Int
    var dels: Int
    var lines: [Line]
    var id: String { path }

    /// A: added, D: deleted, R: renamed, M: modified.
    var letter: String {
        switch status {
        case "added": "A"
        case "deleted": "D"
        case "renamed": "R"
        default: "M"
        }
    }

    /// Split git's diff into its files, and give each the counts and status the daemon worked out.
    static func parse(_ resp: DiffResp) -> [DiffFile] {
        var out: [DiffFile] = []
        var inHunk = false
        var n = 0
        for raw in resp.text.split(separator: "\n", omittingEmptySubsequences: false) {
            n += 1
            let line = raw.hasSuffix("\r") ? raw.dropLast() : raw
            if line.hasPrefix("diff --git ") {
                // "diff --git a/src/x.ts b/src/x.ts": the new path is what follows the last " b/".
                let path = line.range(of: " b/", options: .backwards).map { String(line[$0.upperBound...]) } ?? String(line.dropFirst(11))
                out.append(DiffFile(path: path, status: "modified", adds: 0, dels: 0, lines: []))
                inHunk = false
                continue
            }
            guard !out.isEmpty else { continue }
            let i = out.count - 1
            if line.hasPrefix("@@") {
                inHunk = true
                out[i].lines.append(Line(id: n, kind: .hunk, text: String(line)))
            } else if !inHunk {
                // The file's header: its mode and index lines say nothing the row above doesn't.
                if line.hasPrefix("new file mode") { out[i].status = "added" }
                else if line.hasPrefix("deleted file mode") { out[i].status = "deleted" }
                else if line.hasPrefix("rename from") { out[i].status = "renamed" }
                else if line.hasPrefix("Binary files") { out[i].lines.append(Line(id: n, kind: .note, text: "Binary file")) }
            } else if line.hasPrefix("+") {
                out[i].adds += 1
                out[i].lines.append(Line(id: n, kind: .add, text: String(line)))
            } else if line.hasPrefix("-") {
                out[i].dels += 1
                out[i].lines.append(Line(id: n, kind: .del, text: String(line)))
            } else if line.hasPrefix("\\") {
                out[i].lines.append(Line(id: n, kind: .note, text: String(line.dropFirst(2))))
            } else if line == "[diff truncated]" {
                continue
            } else {
                out[i].lines.append(Line(id: n, kind: .same, text: String(line)))
            }
        }
        // Git ends the text with a newline: that isn't an empty line of the last file.
        if let last = out.indices.last, let tail = out[last].lines.last, tail.kind == .same, tail.text.isEmpty {
            out[last].lines.removeLast()
        }
        // The daemon's list has the last word on counts and status, and may name files the text was cut before.
        var seen = Set<String>()
        for f in resp.files where !f.path.isEmpty {
            seen.insert(f.path)
            if let i = out.firstIndex(where: { $0.path == f.path }) {
                out[i].status = f.status
                out[i].adds = f.adds
                out[i].dels = f.dels
            } else {
                out.append(DiffFile(path: f.path, status: f.status, adds: f.adds, dels: f.dels, lines: []))
            }
        }
        // Two entries for one path (a file changed twice in a cut diff) would break the list's ids.
        var ids = Set<String>()
        return out.filter { ids.insert($0.path).inserted }
    }
}

/// "+12 −3" with the additions and removals in their colours.
struct DiffCount: View {
    let adds: Int
    let dels: Int
    var size: CGFloat = 12

    var body: some View {
        HStack(spacing: 5) {
            Text("+\(adds)").foregroundStyle(Theme.ok)
            Text("\u{2212}\(dels)").foregroundStyle(Theme.bad)
        }
        .font(.system(size: size, weight: .medium, design: .monospaced))
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(adds) added, \(dels) removed")
    }
}

/// The Changes panel: a column beside the task on a Mac, a sheet on an iPhone.
struct ChangesPanel: View {
    @EnvironmentObject var store: Store
    @Environment(\.accessibilityReduceMotion) private var still
    let task: Int
    /// The task's own count: when it moves, the diff is fetched again.
    let stat: DiffStat?
    let close: () -> Void
    @State private var files: [DiffFile] = []
    @State private var shut: Set<String> = []
    @State private var raw = ""
    @State private var at: Double = 0
    @State private var truncated = false
    @State private var loaded = false
    @State private var problem: String?
    @State private var copied = false

    /// A file this long starts closed, so a big change opens as a list of files.
    private static let long = 400

    private var adds: Int { stat?.adds ?? files.map(\.adds).reduce(0, +) }
    private var dels: Int { stat?.dels ?? files.map(\.dels).reduce(0, +) }
    private var allShut: Bool { !files.isEmpty && files.allSatisfy { shut.contains($0.path) } }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 4) {
                Text("Changes").font(.system(size: 15, weight: .semibold)).frame(maxWidth: .infinity, alignment: .leading)
                if !files.isEmpty {
                    Button(allShut ? "Open all" : "Close all") {
                        withAnimation(still ? nil : .easeOut(duration: 0.15)) { shut = allShut ? [] : Set(files.map(\.path)) }
                    }
                    .buttonStyle(GhostButton())
                    Button(copied ? "Copied" : "Copy diff") {
                        Clipboard.copy(raw)
                        copied = true
                        Task {
                            try? await Task.sleep(for: .seconds(1.6))
                            copied = false
                        }
                    }
                    .buttonStyle(GhostButton())
                }
                Button(action: close) { Image(systemName: "xmark").font(.system(size: 11, weight: .semibold)) }
                    .buttonStyle(GhostButton())
                    .keyboardShortcut(.cancelAction)
                    .accessibilityLabel("Close changes")
            }
            .padding(.leading, 18)
            .padding(.trailing, 10)
            .padding(.top, 12)
            .padding(.bottom, 6)
            HStack(spacing: 8) {
                if files.isEmpty {
                    Text(loaded ? "Nothing has changed yet." : "Reading the changes…")
                } else {
                    Text("\(files.count) file\(files.count == 1 ? "" : "s")")
                    DiffCount(adds: adds, dels: dels, size: 12.5)
                    if at > 0 { Text("as of \(When.clock(at))") }
                }
                Spacer(minLength: 0)
            }
            .font(.system(size: 12.5))
            .foregroundStyle(Theme.muted)
            .padding(.horizontal, 18)
            .padding(.bottom, 12)
            Rectangle().fill(Theme.rule).frame(height: 1)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                    if let problem {
                        Text(problem).font(.system(size: 13)).foregroundStyle(Theme.bad).padding(18)
                    }
                    ForEach(files) { file in
                        Section {
                            if !shut.contains(file.path) {
                                if file.lines.isEmpty {
                                    Text(truncated ? "Not shown: the diff was cut short before this file." : "No lines to show.")
                                        .font(.system(size: 12.5))
                                        .foregroundStyle(Theme.muted)
                                        .padding(.horizontal, 18)
                                        .padding(.vertical, 8)
                                }
                                ForEach(file.lines) { DiffLineRow(line: $0) }
                            }
                        } header: {
                            header(file)
                        }
                    }
                    if truncated, !files.isEmpty {
                        Text("The diff is long and was cut short.")
                            .font(.system(size: 12.5))
                            .foregroundStyle(Theme.muted)
                            .padding(18)
                    }
                }
                .padding(.bottom, 16)
            }
        }
        .background(Theme.bg)
        .task(id: "\(stat?.files ?? -1)|\(stat?.adds ?? 0)|\(stat?.dels ?? 0)") { await load() }
    }

    private func header(_ file: DiffFile) -> some View {
        let open = !shut.contains(file.path)
        return Button {
            withAnimation(still ? nil : .easeOut(duration: 0.15)) {
                if shut.remove(file.path) == nil { shut.insert(file.path) }
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "chevron.right")
                    .font(.system(size: 9, weight: .semibold))
                    .rotationEffect(.degrees(open ? 90 : 0))
                    .foregroundStyle(Theme.muted)
                    .frame(width: 10)
                Text(file.letter).font(.system(size: 11, weight: .semibold, design: .monospaced)).foregroundStyle(Theme.muted)
                Text(file.path)
                    .font(.system(size: 12.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
                    .truncationMode(.head)
                    .frame(maxWidth: .infinity, alignment: .leading)
                DiffCount(adds: file.adds, dels: file.dels, size: 11.5)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 34)
            .background(Theme.bg)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.rule).frame(height: 1) }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(file.path)
        .accessibilityLabel("\(file.path), \(file.adds) added, \(file.dels) removed")
        .accessibilityValue(open ? "Open" : "Closed")
    }

    private func load() async {
        do {
            let d = try await store.diff(task)
            let parsed = await Task.detached(priority: .userInitiated) { DiffFile.parse(d) }.value
            guard !Task.isCancelled else { return }
            // The first time, long files start closed. After that, what was opened or closed stays so.
            if !loaded { shut = Set(parsed.filter { $0.lines.count > Self.long }.map(\.path)) }
            files = parsed
            raw = d.text
            at = d.at
            truncated = d.truncated
            problem = nil
            loaded = true
        } catch is CancellationError {
        } catch let e as URLError where e.code == .cancelled {
        } catch {
            problem = error.localizedDescription
            loaded = true
        }
    }
}

/// One line of a diff: added lines on a wash of green, removed ones on red.
private struct DiffLineRow: View {
    let line: DiffFile.Line

    var body: some View {
        Text(line.text.isEmpty ? " " : line.text)
            .font(.system(size: 12, design: .monospaced))
            .foregroundStyle(line.kind == .hunk || line.kind == .note ? Theme.muted : Theme.text)
            .lineSpacing(1)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 14)
            .padding(.vertical, line.kind == .hunk ? 4 : 1.5)
            .background(tint)
    }

    private var tint: Color {
        switch line.kind {
        case .add: Theme.ok.opacity(0.14)
        case .del: Theme.bad.opacity(0.13)
        case .hunk: Theme.inset
        default: .clear
        }
    }
}
